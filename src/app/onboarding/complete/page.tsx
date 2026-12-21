import type { ReactElement } from "react";
import { headers } from "next/headers";
import { currentUser } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { scheduleOnboardingDiagnostic } from "@/lib/onboarding-journey-diagnostics.server";
import CompleteOnboardingButton from "@/components/CompleteOnboardingButton";
import { YoureInVideoTracker } from "@/components/youre-in-video-tracker";
import { requireOnboardingSobPath } from "@/lib/onboarding-sob-page-guard";
import { supabaseServer } from "@/lib/supabase-server";
import { isQuotableIdentitySource } from "@/lib/v2-identity-anchor-validation";
import { buildVimeoPlayerEmbedUrl } from "@/lib/vimeo-player-embed";

export const dynamic = "force-dynamic";

const WELCOME_VIMEO_ID = "1244458037";

function noteCompleteReached(clerkUserId: string, userAgent: string | null): void {
  try {
    scheduleOnboardingDiagnostic({
      clerkUserId,
      step: "complete",
      outcome: "step_reached",
      journeyId: "server",
      attemptId: crypto.randomUUID(),
      userAgent,
      source: "server",
    });
  } catch {
    // Diagnostics must never block the welcome page.
  }
}

export default async function CompletePage(): Promise<ReactElement> {
  const user = await currentUser();

  if (!user) {
    redirect("/sign-in");
  }

  const md = (user.publicMetadata || {}) as Record<string, unknown>;
  const decision = await requireOnboardingSobPath(user.id, md, "/onboarding/complete");
  noteCompleteReached(user.id, (await headers()).get("user-agent"));

  if (decision.status !== "welcome_ready") {
    redirect("/onboarding/sms");
  }

  let identityAnchor: string | null = null;
  let goalTitle: string | null = null;
  let goalBehavior: string | null = null;

  try {
    const { data: profile } = await supabaseServer
      .from("user_profiles")
      .select("preferred_name, identity_anchor_text, identity_source")
      .eq("clerk_user_id", user.id)
      .maybeSingle();

    const idSrc =
      typeof profile?.identity_source === "string" ? profile.identity_source.trim() : null;
    identityAnchor =
      typeof profile?.identity_anchor_text === "string" &&
      isQuotableIdentitySource(idSrc)
        ? profile.identity_anchor_text.trim()
        : null;

    const { data: activeCommitments, count: activeCount, error: activeError } = await supabaseServer
      .from("v2_commitment")
      .select("id, title, behavior_statement", { count: "exact" })
      .eq("clerk_user_id", user.id)
      .eq("status", "active")
      .is("member_deleted_at", null);

    const commitmentForSummary =
      !activeError && activeCount === 1 ? (activeCommitments?.[0] ?? null) : null;
    goalTitle =
      typeof commitmentForSummary?.title === "string" ? commitmentForSummary.title : null;
    goalBehavior =
      typeof commitmentForSummary?.behavior_statement === "string"
        ? commitmentForSummary.behavior_statement
        : null;
  } catch {
    identityAnchor = null;
    goalTitle = null;
    goalBehavior = null;
  }

  const welcomeVideoSrc = buildVimeoPlayerEmbedUrl(WELCOME_VIMEO_ID);

  return (
    <div className="space-y-8 text-center">
      <h1 className="text-4xl font-bold">You&apos;re In!</h1>

      {welcomeVideoSrc ? (
        <div className="overflow-hidden rounded-xl border bg-black text-left">
          <div className="relative aspect-video w-full">
            <iframe
              data-youre-in-player=""
              title="Welcome to Summitt Mindset"
              src={welcomeVideoSrc}
              className="absolute inset-0 h-full w-full"
              allow="fullscreen; picture-in-picture"
              allowFullScreen
            />
          </div>
        </div>
      ) : null}
      <YoureInVideoTracker />

      <section className="rounded-xl border bg-gray-50 p-6 text-left space-y-3">
        <h2 className="font-semibold text-gray-900">Your Setup</h2>
        {identityAnchor ? (
          <p className="text-sm text-gray-800">
            <span className="font-semibold">Identity:</span> {identityAnchor}
          </p>
        ) : null}
        {goalTitle ? (
          <p className="text-sm text-gray-800">
            <span className="font-semibold">Current Goal:</span> {goalTitle}
          </p>
        ) : null}
        {goalBehavior ? (
          <p className="text-sm text-gray-800">{goalBehavior}</p>
        ) : null}
        <p className="text-sm text-gray-800">
          <a href="/user" className="underline">
            Manage daily texts in Account
          </a>
        </p>
      </section>

      <CompleteOnboardingButton />
    </div>
  );
}
