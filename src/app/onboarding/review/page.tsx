import type { ReactElement } from "react";
import { currentUser } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import Link from "next/link";
import { headers } from "next/headers";
import { scheduleOnboardingDiagnostic } from "@/lib/onboarding-journey-diagnostics.server";
import { requireOnboardingSobPath } from "@/lib/onboarding-sob-page-guard";
import { supabaseServer } from "@/lib/supabase-server";
import { shouldShowReviewCoachPatNote } from "@/lib/onboarding-coherence";
import { isQuotableIdentitySource } from "@/lib/v2-identity-anchor-validation";
import {
  isOnboardingGoalIntakeOrigin,
  normalizeOnboardingGoalText,
  preserveExactTimestamp,
} from "@/lib/onboarding-review-revision";
import ReviewAcknowledgeButton from "./review-acknowledge-button";

export const dynamic = "force-dynamic";

function noteReviewLoadFailure(clerkUserId: string): void {
  try {
    scheduleOnboardingDiagnostic({
      clerkUserId,
      step: "review",
      outcome: "load_failed",
      errorCode: "render_failed",
      journeyId: "server",
      attemptId: crypto.randomUUID(),
      source: "server",
    });
  } catch {
    // A missing diagnostic must not hide the reload message.
  }
}

function ReviewLoadError({
  clerkUserId,
  message,
  recordFailure = true,
}: {
  clerkUserId: string;
  message: string;
  recordFailure?: boolean;
}): ReactElement {
  if (recordFailure) noteReviewLoadFailure(clerkUserId);
  return (
    <div className="space-y-6">
      <h1 className="text-3xl font-bold">Review your setup</h1>
      <p className="text-gray-700">{message}</p>
      <Link href="/onboarding/commitment" className="inline-block border rounded-md py-3 px-4 text-sm font-medium">
        Go to My Current Goal
      </Link>
    </div>
  );
}

export default async function ReviewPage(): Promise<ReactElement> {
  const user = await currentUser();
  if (!user) redirect("/sign-in");

  const md = (user.publicMetadata || {}) as Record<string, unknown>;
  await requireOnboardingSobPath(user.id, md, "/onboarding/review");
  scheduleOnboardingDiagnostic({
    clerkUserId: user.id,
    step: "review",
    outcome: "step_reached",
    journeyId: "server",
    attemptId: crypto.randomUUID(),
    userAgent: (await headers()).get("user-agent"),
    source: "server",
  });

  const { data: profile, error: profileError } = await supabaseServer
    .from("user_profiles")
    .select("preferred_name, identity_anchor_text, identity_source, active_identity_version_id")
    .eq("clerk_user_id", user.id)
    .maybeSingle();

  if (profileError) {
    return <ReviewLoadError clerkUserId={user.id} message="Could not load Review. Reload this page to try again." />;
  }

  const idSrc =
    typeof profile?.identity_source === "string" ? profile.identity_source.trim() : null;
  const identityVersionId =
    typeof profile?.active_identity_version_id === "string"
      ? profile.active_identity_version_id
      : null;
  let anchor: string | null = null;
  let identityUpdatedAt: string | null = null;
  if (identityVersionId && isQuotableIdentitySource(idSrc)) {
    const { data: identityVersion, error: identityError } = await supabaseServer
      .from("user_identity_version")
      .select("id, clerk_user_id, identity_anchor_text, is_active, updated_at")
      .eq("id", identityVersionId)
      .eq("clerk_user_id", user.id)
      .maybeSingle();
    if (identityError) {
      return <ReviewLoadError clerkUserId={user.id} message="Could not load Review. Reload this page to try again." />;
    }
    const versionAnchor =
      typeof identityVersion?.identity_anchor_text === "string"
        ? identityVersion.identity_anchor_text
        : "";
    identityUpdatedAt = preserveExactTimestamp(identityVersion?.updated_at);
    if (
      identityVersion?.id &&
      identityVersion.clerk_user_id === user.id &&
      identityVersion.is_active === true &&
      identityUpdatedAt &&
      normalizeOnboardingGoalText(versionAnchor) &&
      normalizeOnboardingGoalText(profile?.identity_anchor_text) ===
        normalizeOnboardingGoalText(versionAnchor)
    ) {
      anchor = versionAnchor;
    }
  }

  const { data: proposedRows, error: proposedError } = await supabaseServer
    .from("v2_commitment")
    .select("id, title, behavior_statement")
    .eq("clerk_user_id", user.id)
    .eq("status", "proposed")
    .is("member_deleted_at", null);

  if (proposedError || !Array.isArray(proposedRows)) {
    return <ReviewLoadError clerkUserId={user.id} message="Could not load Review. Reload this page to try again." />;
  }
  if (proposedRows.length !== 1) {
    return (
      <ReviewLoadError clerkUserId={user.id} recordFailure={false} message="Review cannot approve this setup. Go to My Current Goal to continue." />
    );
  }

  const proposed = proposedRows[0];
  const { data: intake, error: intakeError } = await supabaseServer
    .from("v2_commitment_intake")
    .select(
      "coherence_status, selected_area_id, selected_template_id, intake_origin, use_mine_anyway, identity_version_id, review_acknowledged_at, review_binding, clerk_user_id"
    )
    .eq("commitment_id", proposed.id)
    .maybeSingle();

  if (intakeError) {
    return <ReviewLoadError clerkUserId={user.id} message="Could not load Review. Reload this page to try again." />;
  }
  if (!intake || intake.clerk_user_id !== user.id) {
    return (
      <ReviewLoadError clerkUserId={user.id} recordFailure={false} message="Review cannot approve this setup. Go to My Current Goal to continue." />
    );
  }

  const { data: coherence, error: coherenceError } = await supabaseServer
    .from("goal_coherence_log")
    .select("direct_connection_likely, confidence, coach_pat_note_text, clerk_user_id")
    .eq("commitment_id", proposed.id)
    .maybeSingle();

  if (coherenceError) {
    return <ReviewLoadError clerkUserId={user.id} message="Could not load Review. Reload this page to try again." />;
  }
  if (!coherence || coherence.clerk_user_id !== user.id) {
    return (
      <ReviewLoadError clerkUserId={user.id} recordFailure={false} message="Review cannot approve this setup. Go to My Current Goal to continue." />
    );
  }

  const canAcknowledge =
    Boolean(anchor) &&
    Boolean(identityVersionId) &&
    Boolean(identityUpdatedAt) &&
    typeof proposed.id === "string" &&
    typeof proposed.title === "string" &&
    typeof proposed.behavior_statement === "string" &&
    typeof intake.selected_area_id === "string" &&
    isOnboardingGoalIntakeOrigin(intake.intake_origin) &&
    typeof intake.use_mine_anyway === "boolean";

  const showPatNote =
    coherence &&
    intake &&
    shouldShowReviewCoachPatNote({
      coherence_status: intake.coherence_status,
      direct_connection_likely: coherence.direct_connection_likely,
      confidence: coherence.confidence,
      coach_pat_note_text: coherence.coach_pat_note_text,
    });

  return (
    <div className="space-y-10">
      <header className="space-y-3">
        <h1 className="text-3xl font-bold">Review your setup</h1>
        <p className="text-gray-600">
          Make sure Coach Pat has the right identity line and daily goal before text check-ins.
        </p>
      </header>

      <section className="border rounded-xl bg-gray-50 p-6 space-y-4 text-left">
        <div>
          <p className="text-xs uppercase tracking-wide text-gray-500">My Identity</p>
          <p className="mt-2 text-gray-900">{anchor ?? "—"}</p>
        </div>
        <div>
          <p className="text-xs uppercase tracking-wide text-gray-500">My Current Goal</p>
          <p className="mt-2 font-medium text-gray-900">{proposed?.title ?? "—"}</p>
          <p className="mt-1 text-sm text-gray-700">{proposed?.behavior_statement ?? ""}</p>
        </div>
        {showPatNote && coherence?.coach_pat_note_text ? (
          <div className="rounded-lg border border-stone-200 bg-white p-4">
            <p className="text-xs uppercase tracking-wide text-gray-500">Coach Pat</p>
            <p className="mt-2 text-sm text-gray-800">{coherence.coach_pat_note_text}</p>
          </div>
        ) : null}
      </section>

      <div className="flex flex-col sm:flex-row gap-3">
        <Link
          href="/onboarding/identity"
          className="flex-1 text-center border rounded-md py-3 text-sm font-medium"
        >
          Edit Identity
        </Link>
        <Link
          href="/onboarding/commitment"
          className="flex-1 text-center border rounded-md py-3 text-sm font-medium"
        >
          Edit Current Goal
        </Link>
        {canAcknowledge && anchor && identityVersionId && identityUpdatedAt && isOnboardingGoalIntakeOrigin(intake.intake_origin) ? (
          <ReviewAcknowledgeButton
            displayFacts={{
              clerkUserId: user.id,
              commitmentId: proposed.id,
              identityVersionId,
              identityAnchor: anchor,
              identityUpdatedAt,
              title: proposed.title,
              behaviorStatement: proposed.behavior_statement,
              selectedAreaId: intake.selected_area_id,
              selectedTemplateId:
                typeof intake.selected_template_id === "string" ? intake.selected_template_id : null,
              intakeOrigin: intake.intake_origin,
              useMineAnyway: intake.use_mine_anyway,
              approvalState: intake.review_acknowledged_at ? "present" : "null",
              reviewAcknowledgedAt: preserveExactTimestamp(intake.review_acknowledged_at),
              reviewBinding:
                typeof intake.review_binding === "string" ? intake.review_binding : null,
            }}
          />
        ) : (
          <p className="flex-1 text-sm text-gray-700 self-center">
            Review cannot approve this setup. Go to My Current Goal to continue.
          </p>
        )}
      </div>
    </div>
  );
}
