import { auth } from "@clerk/nextjs/server";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
import type { OnboardingDiagnosticErrorCode } from "@/lib/onboarding-journey-diagnostics";
import { recordOnboardingApiEvent } from "@/lib/onboarding-journey-diagnostics.server";
import { supabaseServer } from "@/lib/supabase-server";
import {
  normalizeIntakeWhitespace,
  validateBehaviorStatementIntake,
  validateCommitmentTitleIntake,
} from "@/lib/v2-commitment-intake-validation";
import {
  requireWeakAcceptForWarn,
  validateGoalBehaviorTiered,
  validateGoalTitleTiered,
} from "@/lib/onboarding-intake-validation";
import { buildCoherenceForCommitment } from "@/lib/onboarding-persist-commitment";
import { getTemplateById, isGoalAreaId } from "@/lib/onboarding-goal-templates";
import {
  isOnboardingGoalIntakeOrigin,
  normalizeOnboardingGoalText,
  parseOnboardingGoalSaveStart,
  preserveExactTimestamp,
} from "@/lib/onboarding-review-revision";
import { runSobSaveOnboardingCommitment } from "@/lib/onboarding-save-commitment";

const REFRESH_OLD_CLIENT =
  "This page is out of date. Reload My Current Goal and try again.";

function parseIntakeOrigin(
  raw: unknown
): "user_written" | "generated" | "template" | "recommended" {
  if (raw === "generated" || raw === "template" || raw === "recommended") return raw;
  return "user_written";
}

export async function POST() {
  return new Response(JSON.stringify({ error: REFRESH_OLD_CLIENT }), { status: 409 });
}

export async function PUT(req: Request) {
  let diagnosticUserId: string | null = null;
  try {
    const { userId } = await auth();

    if (!userId) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
      });
    }
    diagnosticUserId = userId;

    const note = (
      outcome: "request_received" | "validation_blocked" | "save_failed" | "save_succeeded",
      errorCode: OnboardingDiagnosticErrorCode = "none"
    ) => recordOnboardingApiEvent({ request: req, clerkUserId: userId, step: "goal", outcome, errorCode });

    await note("request_received");

    const md = await getClerkPublicMetadata(userId);
    if (md?.onboardingCompleted === true) {
      await note("save_failed", "forbidden");
      return new Response(JSON.stringify({ error: "Onboarding already completed." }), {
        status: 403,
      });
    }

    const { count: existingActiveCount, error: existingActiveError } = await supabaseServer
      .from("v2_commitment")
      .select("id", { count: "exact", head: true })
      .eq("clerk_user_id", userId)
      .eq("status", "active")
      .is("member_deleted_at", null);

    if (existingActiveError) {
      await note("save_failed", "conflict");
      return new Response(JSON.stringify({ error: "Could not check your commitment." }), {
        status: 503,
      });
    }

    if ((existingActiveCount ?? 0) > 0) {
      await note("save_failed", "conflict");
      return new Response(
        JSON.stringify({
          error: "Your commitment is already active. Continue to the final step to finish onboarding.",
        }),
        { status: 409 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const intakeWeakAccept = body?.intake_weak_accept === true;

    const titleRaw = typeof body?.commitment_title === "string" ? body.commitment_title : "";
    const behaviorRaw =
      typeof body?.behavior_statement === "string" ? body.behavior_statement : "";

    const titleTier = requireWeakAcceptForWarn(
      validateGoalTitleTiered(titleRaw, { intakeWeakAccept }),
      intakeWeakAccept
    );
    if (titleTier.tier === "block") {
      await note("validation_blocked", "invalid_title");
      return new Response(JSON.stringify({ error: titleTier.error }), { status: 400 });
    }
    if (titleTier.tier === "warn") {
      await note("validation_blocked", "invalid_title");
      return new Response(JSON.stringify({ error: titleTier.error }), { status: 400 });
    }

    const behaviorTier = requireWeakAcceptForWarn(
      validateGoalBehaviorTiered(behaviorRaw, { intakeWeakAccept }),
      intakeWeakAccept
    );
    if (behaviorTier.tier === "block") {
      await note("validation_blocked", "invalid_behavior");
      return new Response(JSON.stringify({ error: behaviorTier.error }), { status: 400 });
    }
    if (behaviorTier.tier === "warn") {
      await note("validation_blocked", "invalid_behavior");
      return new Response(JSON.stringify({ error: behaviorTier.error }), { status: 400 });
    }

    const titleErr = validateCommitmentTitleIntake(titleRaw);
    if (titleErr) {
      await note("validation_blocked", "invalid_title");
      return new Response(JSON.stringify({ error: titleErr }), { status: 400 });
    }

    const behaviorErr = validateBehaviorStatementIntake(behaviorRaw);
    if (behaviorErr) {
      await note("validation_blocked", "invalid_behavior");
      return new Response(JSON.stringify({ error: behaviorErr }), { status: 400 });
    }

    const selectedAreaId =
      typeof body?.selected_area_id === "string" ? body.selected_area_id : "";
    if (!isGoalAreaId(selectedAreaId)) {
      await note("validation_blocked", "missing_focus");
      return new Response(JSON.stringify({ error: "Choose a focus area for your goal." }), {
        status: 400,
      });
    }

    const selectedTemplateId =
      typeof body?.selected_template_id === "string" ? body.selected_template_id : null;
    if (selectedTemplateId && !getTemplateById(selectedTemplateId)) {
      await note("validation_blocked", "invalid_input");
      return new Response(JSON.stringify({ error: "Invalid goal template." }), { status: 400 });
    }

    const { data: profile, error: profileError } = await supabaseServer
      .from("user_profiles")
      .select("identity_anchor_text, active_identity_version_id")
      .eq("clerk_user_id", userId)
      .maybeSingle();

    if (profileError) {
      await note("save_failed", "persistence");
      return new Response(JSON.stringify({ error: "Could not check your identity." }), {
        status: 503,
      });
    }

    if (!profile?.active_identity_version_id) {
      await note("validation_blocked", "missing_identity");
      return new Response(
        JSON.stringify({ error: "Save your identity before choosing a goal." }),
        { status: 400 }
      );
    }

    const { data: identityVersion, error: identityError } = await supabaseServer
      .from("user_identity_version")
      .select("id, clerk_user_id, identity_anchor_text, is_active, updated_at")
      .eq("id", profile.active_identity_version_id)
      .eq("clerk_user_id", userId)
      .maybeSingle();

    if (identityError) {
      await note("save_failed", "persistence");
      return new Response(JSON.stringify({ error: "Could not check your identity." }), {
        status: 503,
      });
    }

    const identityAnchor =
      typeof identityVersion?.identity_anchor_text === "string"
        ? normalizeOnboardingGoalText(identityVersion.identity_anchor_text)
        : "";
    const identityUpdatedAt = preserveExactTimestamp(identityVersion?.updated_at);
    if (
      !identityVersion?.id ||
      identityVersion.clerk_user_id !== userId ||
      identityVersion.is_active !== true ||
      !identityAnchor ||
      !identityUpdatedAt ||
      normalizeOnboardingGoalText(profile.identity_anchor_text) !== identityAnchor
    ) {
      await note("validation_blocked", "missing_identity");
      return new Response(
        JSON.stringify({ error: "Save your identity before choosing a goal." }),
        { status: 400 }
      );
    }

    const parsedStart = parseOnboardingGoalSaveStart(body);
    if (!parsedStart.ok || parsedStart.start.clerkUserId !== userId) {
      await note("validation_blocked", "invalid_input");
      return new Response(JSON.stringify({ error: "Reload My Current Goal and try again." }), {
        status: 400,
      });
    }

    const title = normalizeIntakeWhitespace(titleRaw);
    const behaviorStatement = normalizeIntakeWhitespace(behaviorRaw);
    const intakeOrigin = isOnboardingGoalIntakeOrigin(body?.intake_origin)
      ? body.intake_origin
      : parseIntakeOrigin(body?.intake_origin);
    const identityVersionId = identityVersion.id;

    const bridgeQuestionOmitted = !Object.prototype.hasOwnProperty.call(
      body ?? {},
      "bridge_question_asked"
    );
    const userResponseOmitted = !Object.prototype.hasOwnProperty.call(body ?? {}, "user_response");
    let bridgeQuestionAsked =
      typeof body?.bridge_question_asked === "string" ? body.bridge_question_asked : null;
    let userResponse = typeof body?.user_response === "string" ? body.user_response : null;

    if (
      (bridgeQuestionOmitted || userResponseOmitted) &&
      (parsedStart.start.kind === "existing" || parsedStart.start.kind === "repair")
    ) {
      const { data: storedCoherence, error: coherenceError } = await supabaseServer
        .from("goal_coherence_log")
        .select("bridge_question_asked, user_response")
        .eq("commitment_id", parsedStart.start.commitmentId)
        .eq("clerk_user_id", userId)
        .maybeSingle();
      if (coherenceError) {
        await note("save_failed", "persistence");
        return new Response(JSON.stringify({ error: "Could not check your current goal." }), {
          status: 503,
        });
      }
      if (bridgeQuestionOmitted) {
        bridgeQuestionAsked =
          typeof storedCoherence?.bridge_question_asked === "string"
            ? storedCoherence.bridge_question_asked
            : null;
      }
      if (userResponseOmitted) {
        userResponse =
          typeof storedCoherence?.user_response === "string" ? storedCoherence.user_response : null;
      }
    }

    const coherence = buildCoherenceForCommitment({
      selectedAreaId,
      selectedTemplateId,
      intakeOrigin,
      useMineAnyway: intakeWeakAccept,
      identityVersionId,
      identityAnchor,
      goalTitle: title,
      goalBehavior: behaviorStatement,
      bridgeQuestionAsked,
      userResponse,
    });

    const saved = await runSobSaveOnboardingCommitment({
      clerkUserId: userId,
      start: parsedStart.start,
      requested: {
        title,
        behaviorStatement,
        selectedAreaId,
        selectedTemplateId,
        intakeOrigin,
        useMineAnyway: intakeWeakAccept,
      },
      identityVersionId,
      identityAnchor,
      coherence,
      bridgeQuestionAsked,
      userResponse,
      bridgeQuestionOmitted,
      userResponseOmitted,
    });

    if (!saved.ok) {
      const diagnosticCode: OnboardingDiagnosticErrorCode =
        saved.code === "account_deletion_blocked"
          ? "account_deletion"
          : saved.code === "no_identity"
            ? "missing_identity"
            : saved.code === "active_goal" || saved.code === "conflict" || saved.code === "stale" || saved.code === "unsafe"
              ? "conflict"
              : saved.code === "invalid"
                ? "invalid_input"
                : "persistence";
      await note(
        saved.code === "invalid" || saved.code === "no_identity" ? "validation_blocked" : "save_failed",
        diagnosticCode
      );
      const status =
        saved.code === "active_goal" ||
        saved.code === "conflict" ||
        saved.code === "stale" ||
        saved.code === "unsafe" ||
        saved.code === "account_deletion_blocked"
          ? 409
          : saved.code === "no_identity" || saved.code === "invalid"
            ? 400
            : 500;
      return new Response(JSON.stringify({ error: saved.message }), { status });
    }

    if (
      (parsedStart.start.kind === "existing" || parsedStart.start.kind === "repair") &&
      saved.commitmentId !== parsedStart.start.commitmentId
    ) {
      await note("save_failed", "persistence");
      return new Response(JSON.stringify({ error: "Failed to save commitment" }), { status: 500 });
    }

    await note("save_succeeded");
    return Response.json({ ok: true, commitmentId: saved.commitmentId });
  } catch (err) {
    console.error("[onboarding/commitment]", err);
    if (diagnosticUserId) {
      await recordOnboardingApiEvent({
        request: req,
        clerkUserId: diagnosticUserId,
        step: "goal",
        outcome: "save_failed",
        errorCode: "server",
      });
    }
    return new Response(JSON.stringify({ error: "Server error" }), { status: 500 });
  }
}
