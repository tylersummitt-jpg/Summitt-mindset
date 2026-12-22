import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { getClerkPublicMetadata } from "@/lib/clerk-rest";
import { recordOnboardingApiEvent } from "@/lib/onboarding-journey-diagnostics.server";
import {
  sanitizeDiagnosticId,
  type OnboardingDiagnosticErrorCode,
} from "@/lib/onboarding-journey-diagnostics";
import {
  requireWeakAcceptForWarn,
  validateIdentityAnchorTiered,
  validateOtherTextTiered,
  validatePreferredNameTiered,
} from "@/lib/onboarding-intake-validation";
import {
  loadActiveOnboardingImportantPeople,
  onboardingPeopleLengthError,
  parseOnboardingImportantPeopleFromBody,
  persistOnboardingIdentity,
} from "@/lib/onboarding-persist-identity";
import {
  onboardingPeopleSubmissionAgrees,
  parseEditedImportantPeopleTypes,
  parseOnboardingIdentitySaveStart,
} from "@/lib/onboarding-review-revision";
import { V2_IDENTITY_ANCHOR_MAX_CHARS } from "@/lib/v2-identity-anchor-validation";
import { normalizeOnboardingGoalText } from "@/lib/onboarding-review-revision";
import {
  IDENTITY_INGREDIENT_OTHER_ID,
  normalizeIngredientIds,
} from "@/lib/onboarding-identity-templates";

const ROUTE = "/api/onboarding/identity";

const UI_SESSION = "Your session expired. Please sign in again.";
const UI_SAVE_GENERIC = "We couldn’t save this step. Please try again.";
const REFRESH_OLD_CLIENT = "This page is out of date. Reload My Identity and try again.";
const UI_IDENTITY_LENGTH = "Keep your identity to 220 characters.";

function validatedAttemptId(req: Request): string | null {
  const attemptId = sanitizeDiagnosticId(req.headers.get("x-onboarding-attempt"), "");
  return attemptId || null;
}

function logIdentitySaveFailure(args: {
  persistCode: string;
  status: number;
  attemptId: string | null;
}): void {
  console.error(ROUTE, {
    persistCode: args.persistCode,
    status: args.status,
    attemptId: args.attemptId,
  });
}

function parseIntakeOrigin(
  raw: unknown
): "user_written" | "generated" | "template" | null {
  if (raw === "user_written" || raw === "generated" || raw === "template") return raw;
  return null;
}

export async function POST() {
  return NextResponse.json({ error: REFRESH_OLD_CLIENT }, { status: 409 });
}

export async function PUT(req: Request) {
  let diagnosticUserId: string | null = null;
  try {
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ error: UI_SESSION }, { status: 401 });
    }
    diagnosticUserId = userId;

    const note = (
      outcome: "request_received" | "validation_blocked" | "save_failed" | "save_succeeded",
      errorCode: OnboardingDiagnosticErrorCode = "none"
    ) => recordOnboardingApiEvent({ request: req, clerkUserId: userId, step: "identity", outcome, errorCode });

    await note("request_received");

    const existing = await getClerkPublicMetadata(userId);
    if (existing?.onboardingCompleted === true) {
      await note("save_failed", "forbidden");
      return NextResponse.json(
        {
          error: "Use Edit identity in Victory Room to update your identity.",
          code: "onboarding_completed",
        },
        { status: 403 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsedStart = parseOnboardingIdentitySaveStart(body);
    if (!parsedStart.ok || parsedStart.start.clerkUserId !== userId) {
      await note("validation_blocked", "invalid_input");
      return Response.json({ error: "Reload My Identity and try again." }, { status: 400 });
    }

    if (!Array.isArray(body.important_people)) {
      await note("validation_blocked", "invalid_input");
      return Response.json({ error: "Reload My Identity and try again." }, { status: 400 });
    }

    const intakeOrigin = parseIntakeOrigin(body.intake_origin);
    if (
      !intakeOrigin ||
      typeof body.use_mine_anyway !== "boolean" ||
      typeof body.replace_important_people !== "boolean"
    ) {
      await note("validation_blocked", "invalid_input");
      return Response.json({ error: "Reload My Identity and try again." }, { status: 400 });
    }

    const intakeWeakAccept = body.intake_weak_accept === true;
    const canonicalAnchor = normalizeOnboardingGoalText(body.identity_anchor_text);
    if (canonicalAnchor.length > V2_IDENTITY_ANCHOR_MAX_CHARS) {
      await note("validation_blocked", "invalid_input");
      return Response.json({ error: UI_IDENTITY_LENGTH }, { status: 400 });
    }

    const preferredTier = validatePreferredNameTiered(body.preferred_name);
    if (preferredTier.tier === "block") {
      await note(
        "validation_blocked",
        preferredTier.error === "Add what Coach Pat should call you." ? "missing_name" : "invalid_input"
      );
      return Response.json({ error: preferredTier.error }, { status: 400 });
    }

    const ingredientIds = normalizeIngredientIds(body.ingredient_ids);
    const otherTextRaw =
      typeof body.other_text === "string" ? body.other_text.trim() : "";
    if (ingredientIds.includes(IDENTITY_INGREDIENT_OTHER_ID) && otherTextRaw) {
      const otherTier = validateOtherTextTiered(otherTextRaw);
      if (otherTier.tier === "block") {
        await note("validation_blocked", "invalid_input");
        return Response.json({ error: otherTier.error }, { status: 400 });
      }
    }

    const anchorTier = requireWeakAcceptForWarn(
      validateIdentityAnchorTiered(canonicalAnchor, { intakeWeakAccept }),
      intakeWeakAccept
    );
    if (anchorTier.tier === "block") {
      await note("validation_blocked", "invalid_input");
      return Response.json({ error: anchorTier.error }, { status: 400 });
    }
    if (anchorTier.tier === "warn") {
      await note("validation_blocked", "weak_anchor");
      return Response.json(
        { error: anchorTier.error ?? "Use mine anyway to continue with this identity line." },
        { status: 400 }
      );
    }

    const normalizedAnchor = canonicalAnchor;
    if (!normalizedAnchor) {
      await note("validation_blocked", "missing_anchor");
      return Response.json({ error: "Add who you are becoming." }, { status: 400 });
    }

    const preferredName =
      typeof body.preferred_name === "string"
        ? normalizeOnboardingGoalText(body.preferred_name)
        : "";

    const responsibilityRaw =
      typeof body.responsibility === "string"
        ? normalizeOnboardingGoalText(body.responsibility)
        : "";
    const responsibility =
      responsibilityRaw.length > 0 ? responsibilityRaw.slice(0, 500) : null;

    const parsedPeople = parseOnboardingImportantPeopleFromBody(body.important_people);
    if (!parsedPeople.ok) {
      await note("validation_blocked", "invalid_input");
      return Response.json({ error: parsedPeople.error }, { status: 400 });
    }
    const importantPeople = parsedPeople.people;
    const parsedEditedTypes = parseEditedImportantPeopleTypes(
      body.edited_important_people_types
    );
    if (!parsedEditedTypes.ok) {
      await note("validation_blocked", "invalid_input");
      return Response.json({ error: "Reload My Identity and try again." }, { status: 400 });
    }
    const originalPeople = parsedStart.start.importantPeople;
    if (parsedStart.start.kind === "empty") {
      const loadedPeople = await loadActiveOnboardingImportantPeople(userId);
      if (!loadedPeople.ok) {
        await note("save_failed", "persistence");
        return NextResponse.json({ error: UI_SAVE_GENERIC }, { status: 500 });
      }
    }
    const lengthError = onboardingPeopleLengthError(importantPeople, originalPeople);
    if (lengthError) {
      await note("validation_blocked", "invalid_input");
      return Response.json({ error: lengthError }, { status: 400 });
    }
    const replaceImportantPeople = body.replace_important_people;
    if (
      !onboardingPeopleSubmissionAgrees({
        originalPeople,
        requestedPeople: importantPeople,
        editedTypes: parsedEditedTypes.types,
        replaceImportantPeople,
      })
    ) {
      await note("validation_blocked", "invalid_input");
      return Response.json({ error: "Reload My Identity and try again." }, { status: 400 });
    }

    const clarityScore =
      typeof body.clarity_score === "number" && Number.isFinite(body.clarity_score)
        ? Math.min(100, Math.max(0, Math.round(body.clarity_score)))
        : anchorTier.warnReason
          ? 55
          : 80;

    const result = await persistOnboardingIdentity({
      clerkUserId: userId,
      start: parsedStart.start,
      preferredName,
      identityAnchorText: normalizedAnchor,
      ingredientIds,
      otherText: otherTextRaw ? otherTextRaw.slice(0, 400) : null,
      intakeOrigin,
      useMineAnyway: body.use_mine_anyway,
      clarityScore,
      importantPeople,
      responsibility,
      replaceImportantPeople,
    });

    if (!result.ok) {
      const status = result.status ?? 500;
      const persistCode = result.code;
      logIdentitySaveFailure({
        persistCode,
        status,
        attemptId: validatedAttemptId(req),
      });
      if (persistCode === "stale" || persistCode === "unsafe") {
        await note("save_failed", "conflict");
      } else if (persistCode === "account_deletion_blocked") {
        await note("save_failed", "account_deletion");
      } else if (persistCode === "invalid") {
        await note("validation_blocked", "invalid_input");
      } else {
        await note("save_failed", "persistence");
      }
      const conflictCode =
        persistCode === "stale" ||
        persistCode === "unsafe" ||
        persistCode === "account_deletion_blocked"
          ? persistCode
          : null;
      return NextResponse.json(
        conflictCode ? { error: result.error, code: conflictCode } : { error: result.error },
        { status }
      );
    }

    if (
      (parsedStart.start.kind === "existing" &&
        result.versionId !== parsedStart.start.versionId) ||
      normalizeOnboardingGoalText(result.identityAnchorText) !==
        normalizeOnboardingGoalText(normalizedAnchor)
    ) {
      logIdentitySaveFailure({
        persistCode: "error",
        status: 500,
        attemptId: validatedAttemptId(req),
      });
      await note("save_failed", "persistence");
      return NextResponse.json({ error: UI_SAVE_GENERIC }, { status: 500 });
    }

    await note("save_succeeded");
    return Response.json({
      ok: true,
      versionId: result.versionId,
      identity_anchor_text: result.identityAnchorText,
    });
  } catch {
    logIdentitySaveFailure({
      persistCode: "server",
      status: 500,
      attemptId: validatedAttemptId(req),
    });
    if (diagnosticUserId) {
      await recordOnboardingApiEvent({
        request: req,
        clerkUserId: diagnosticUserId,
        step: "identity",
        outcome: "save_failed",
        errorCode: "server",
      });
    }
    return NextResponse.json({ error: UI_SAVE_GENERIC }, { status: 500 });
  }
}
