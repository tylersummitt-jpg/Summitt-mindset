import type { ReactElement } from "react";
import { headers } from "next/headers";
import { currentUser } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import OnboardingProgress from "@/components/onboarding-progress";
import { scheduleOnboardingDiagnostic } from "@/lib/onboarding-journey-diagnostics.server";
import { requireOnboardingSobPath } from "@/lib/onboarding-sob-page-guard";
import { loadIdentityOnboardingDraft } from "@/lib/onboarding-load-identity-draft";
import CommitmentClient from "./commitment-client";
import { supabaseServer } from "@/lib/supabase-server";
import { isGoalAreaId } from "@/lib/onboarding-goal-templates";
import {
  isOnboardingGoalIntakeOrigin,
  normalizeOnboardingGoalText,
  preserveExactTimestamp,
  type OnboardingGoalSaveStart,
} from "@/lib/onboarding-review-revision";

export const dynamic = "force-dynamic";

function noteGoalLoadFailure(clerkUserId: string): void {
  try {
    scheduleOnboardingDiagnostic({
      clerkUserId,
      step: "goal",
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

function GoalLoadError({ clerkUserId }: { clerkUserId: string }): ReactElement {
  noteGoalLoadFailure(clerkUserId);
  return (
    <div>
      <OnboardingProgress currentStep={2} />
      <h1 className="text-3xl font-bold mb-3">My Current Goal</h1>
      <p className="text-gray-700">Could not load your current goal. Reload this page to try again.</p>
    </div>
  );
}

function GoalUnsupportedError(): ReactElement {
  return (
    <div>
      <OnboardingProgress currentStep={2} />
      <h1 className="text-3xl font-bold mb-3">My Current Goal</h1>
      <p className="text-gray-700">
        This saved goal cannot be continued from onboarding. Contact support if this continues.
      </p>
    </div>
  );
}

export default async function CommitmentPage(): Promise<ReactElement> {
  const user = await currentUser();

  if (!user) {
    redirect("/sign-in");
  }

  const md = (user.publicMetadata || {}) as Record<string, unknown>;
  await requireOnboardingSobPath(user.id, md, "/onboarding/commitment");
  scheduleOnboardingDiagnostic({
    clerkUserId: user.id,
    step: "goal",
    outcome: "step_reached",
    journeyId: "server",
    attemptId: crypto.randomUUID(),
    userAgent: (await headers()).get("user-agent"),
    source: "server",
  });

  const { data: profile, error: profileError } = await supabaseServer
    .from("user_profiles")
    .select("identity_anchor_text, active_identity_version_id")
    .eq("clerk_user_id", user.id)
    .maybeSingle();

  if (profileError) {
    return <GoalLoadError clerkUserId={user.id} />;
  }

  const { data: proposedRows, error: proposedError } = await supabaseServer
    .from("v2_commitment")
    .select("id, title, behavior_statement")
    .eq("clerk_user_id", user.id)
    .eq("status", "proposed")
    .is("member_deleted_at", null);

  if (proposedError || !Array.isArray(proposedRows) || proposedRows.length > 1) {
    return proposedRows && proposedRows.length > 1 ? <GoalUnsupportedError /> : <GoalLoadError clerkUserId={user.id} />;
  }

  const proposedCommitment = proposedRows[0] ?? null;
  let intake: {
    selected_area_id: string | null;
    selected_template_id: string | null;
    intake_origin: string | null;
    use_mine_anyway: boolean | null;
    review_acknowledged_at: string | null;
    review_binding: string | null;
  } | null = null;
  let intakeMissing = false;
  let coherenceMissing = false;

  if (proposedCommitment?.id) {
    const { data: intakeRow, error: intakeError } = await supabaseServer
      .from("v2_commitment_intake")
      .select(
        "selected_area_id, selected_template_id, intake_origin, use_mine_anyway, review_acknowledged_at, review_binding, clerk_user_id"
      )
      .eq("commitment_id", proposedCommitment.id)
      .maybeSingle();

    if (intakeError) {
      return <GoalLoadError clerkUserId={user.id} />;
    }
    if (!intakeRow) {
      intakeMissing = true;
    } else if (intakeRow.clerk_user_id !== user.id) {
      return <GoalUnsupportedError />;
    } else {
      intake = {
        selected_area_id: intakeRow.selected_area_id,
        selected_template_id: intakeRow.selected_template_id,
        intake_origin: intakeRow.intake_origin,
        use_mine_anyway: intakeRow.use_mine_anyway,
        review_acknowledged_at: preserveExactTimestamp(intakeRow.review_acknowledged_at),
        review_binding:
          typeof intakeRow.review_binding === "string" ? intakeRow.review_binding : null,
      };
    }

    const { data: coherenceRow, error: coherenceError } = await supabaseServer
      .from("goal_coherence_log")
      .select("commitment_id, clerk_user_id")
      .eq("commitment_id", proposedCommitment.id)
      .maybeSingle();

    if (coherenceError) {
      return <GoalLoadError clerkUserId={user.id} />;
    }
    if (!coherenceRow) {
      coherenceMissing = true;
    } else if (coherenceRow.clerk_user_id !== user.id) {
      return <GoalUnsupportedError />;
    }

    const { data: events, error: eventError } = await supabaseServer
      .from("v2_commitment_event")
      .select("id, event_type, source, idempotency_key, clerk_user_id")
      .eq("commitment_id", proposedCommitment.id);

    if (eventError || !Array.isArray(events)) {
      return <GoalLoadError clerkUserId={user.id} />;
    }
    const created = events.filter(
      (event) =>
        event.event_type === "created" &&
        event.source === "onboarding_v2" &&
        event.clerk_user_id === user.id &&
        event.idempotency_key === `onboarding_commitment_created:${proposedCommitment.id}`
    );
    if (events.length !== 1 || created.length !== 1) {
      return <GoalUnsupportedError />;
    }
  }

  const identityVersionId =
    typeof profile?.active_identity_version_id === "string"
      ? profile.active_identity_version_id
      : null;
  let identityAnchor: string | null = null;
  let identityUpdatedAt: string | null = null;
  if (identityVersionId) {
    const { data: identityVersion, error: identityError } = await supabaseServer
      .from("user_identity_version")
      .select("id, clerk_user_id, identity_anchor_text, is_active, updated_at")
      .eq("id", identityVersionId)
      .eq("clerk_user_id", user.id)
      .maybeSingle();
    if (identityError) {
      return <GoalLoadError clerkUserId={user.id} />;
    }
    const versionAnchor =
      typeof identityVersion?.identity_anchor_text === "string"
        ? identityVersion.identity_anchor_text
        : "";
    identityUpdatedAt = preserveExactTimestamp(identityVersion?.updated_at);
    if (
      !identityVersion?.id ||
      identityVersion.clerk_user_id !== user.id ||
      identityVersion.is_active !== true ||
      !identityUpdatedAt ||
      !normalizeOnboardingGoalText(versionAnchor) ||
      normalizeOnboardingGoalText(profile?.identity_anchor_text) !==
        normalizeOnboardingGoalText(versionAnchor)
    ) {
      return <GoalLoadError clerkUserId={user.id} />;
    }
    identityAnchor = versionAnchor;
  }
  const identityDraft = await loadIdentityOnboardingDraft(
    user.id,
    profile?.active_identity_version_id
  );

  let saveStart: OnboardingGoalSaveStart | null = null;
  if (
    identityVersionId &&
    typeof identityAnchor === "string" &&
    identityAnchor.trim() &&
    identityUpdatedAt
  ) {
    if (!proposedCommitment) {
      saveStart = {
        kind: "empty",
        clerkUserId: user.id,
        identityVersionId,
        identityAnchor: identityAnchor.trim(),
        identityUpdatedAt,
        approvalState: "absent",
      };
    } else if (
      typeof proposedCommitment.id === "string" &&
      typeof proposedCommitment.title === "string" &&
      typeof proposedCommitment.behavior_statement === "string" &&
      (intakeMissing || coherenceMissing)
    ) {
      const approvalState = intakeMissing
        ? "absent"
        : intake?.review_acknowledged_at
          ? "present"
          : "null";
      saveStart = {
        kind: "repair",
        clerkUserId: user.id,
        commitmentId: proposedCommitment.id,
        title: proposedCommitment.title,
        behaviorStatement: proposedCommitment.behavior_statement,
        selectedAreaId:
          typeof intake?.selected_area_id === "string" ? intake.selected_area_id : null,
        selectedTemplateId:
          typeof intake?.selected_template_id === "string" ? intake.selected_template_id : null,
        intakeOrigin: isOnboardingGoalIntakeOrigin(intake?.intake_origin)
          ? intake.intake_origin
          : null,
        useMineAnyway: typeof intake?.use_mine_anyway === "boolean" ? intake.use_mine_anyway : null,
        identityVersionId,
        identityAnchor: identityAnchor.trim(),
        identityUpdatedAt,
        intakeMissing,
        coherenceMissing,
        approvalState,
        reviewAcknowledgedAt: intake?.review_acknowledged_at ?? null,
        reviewBinding: intake?.review_binding ?? null,
      };
    } else if (
      typeof proposedCommitment.id === "string" &&
      typeof proposedCommitment.title === "string" &&
      typeof proposedCommitment.behavior_statement === "string" &&
      typeof intake?.selected_area_id === "string" &&
      isOnboardingGoalIntakeOrigin(intake.intake_origin) &&
      typeof intake.use_mine_anyway === "boolean"
    ) {
      saveStart = {
        kind: "existing",
        clerkUserId: user.id,
        commitmentId: proposedCommitment.id,
        title: proposedCommitment.title,
        behaviorStatement: proposedCommitment.behavior_statement,
        selectedAreaId: intake.selected_area_id,
        selectedTemplateId:
          typeof intake.selected_template_id === "string" ? intake.selected_template_id : null,
        intakeOrigin: intake.intake_origin,
        useMineAnyway: intake.use_mine_anyway,
        identityVersionId,
        identityAnchor: identityAnchor.trim(),
        identityUpdatedAt,
        approvalState: intake.review_acknowledged_at ? "present" : "null",
        reviewAcknowledgedAt: intake.review_acknowledged_at,
        reviewBinding: intake.review_binding,
      };
    } else {
      return <GoalLoadError clerkUserId={user.id} />;
    }
  }

  const restoredArea =
    intake?.selected_area_id && isGoalAreaId(intake.selected_area_id)
      ? intake.selected_area_id
      : "";

  return (
    <div>
      <OnboardingProgress currentStep={2} />

      {identityAnchor ? (
        <section className="mb-8 rounded-lg border bg-gray-50 p-4">
          <h2 className="text-lg font-bold text-gray-900 mb-2">My Identity</h2>
          <p className="text-sm text-gray-700">{identityAnchor}</p>
        </section>
      ) : null}

      <h1 className="text-3xl font-bold mb-3">My Current Goal</h1>

      <p className="text-gray-700 mb-2">
        Give Coach Pat one thing to hold you accountable to.
      </p>
      <p className="text-sm text-gray-600 mb-10">
        Start small. The goal is not to impress Coach Pat — it is to give her something real to
        check on.
      </p>

      <CommitmentClient
        initialTitle={proposedCommitment?.title ?? null}
        initialBehaviorStatement={proposedCommitment?.behavior_statement ?? null}
        initialSelectedAreaId={restoredArea}
        initialSelectedTemplateId={
          typeof intake?.selected_template_id === "string" ? intake.selected_template_id : null
        }
        initialIntakeOrigin={
          isOnboardingGoalIntakeOrigin(intake?.intake_origin) ? intake.intake_origin : "user_written"
        }
        initialWeakAccept={intake?.use_mine_anyway === true}
        identityAnchor={identityAnchor}
        saveStart={saveStart}
        personalizationContext={{
          ingredientIds: identityDraft.ingredientIds,
          importantPeople: identityDraft.importantPeople.map((person) => ({
            relationship_type: person.relationship_type,
          })),
        }}
      />
    </div>
  );
}
