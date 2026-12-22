"use client";

import type { ReactElement } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  newOnboardingAttemptId,
  onboardingDiagnosticHeaders,
  reportOnboardingClient,
} from "@/lib/onboarding-journey-diagnostics-client";
import type { OnboardingDiagnosticErrorCode } from "@/lib/onboarding-journey-diagnostics";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  buildRecommendedGoalsForArea,
  getVisibleFocusAreas,
  type GoalAreaId,
  type GoalFocusAreaId,
} from "@/lib/onboarding-goal-templates";
import type { GoalPersonalizationInput } from "@/lib/onboarding-goal-personalization";
import {
  validateGoalBehaviorTiered,
  validateGoalTitleTiered,
} from "@/lib/onboarding-intake-validation";
import { sanitizeGoalOptions } from "@/lib/onboarding-goal-quality";
import {
  normalizeIntakeWhitespace,
  validateBehaviorStatementIntake,
  validateCommitmentTitleIntake,
} from "@/lib/v2-commitment-intake-validation";
import { UseMineAnywayPanel } from "@/components/onboarding-sob/use-mine-anyway";
import { ONBOARDING_GENERATION_CLIENT_DEADLINE_MS } from "@/lib/onboarding-generation-deadlines";
import {
  isOnboardingGoalUuid,
  onboardingGoalSaveStartPayload,
  type OnboardingGoalIntakeOrigin,
  type OnboardingGoalSaveStart,
} from "@/lib/onboarding-review-revision";

const WRITE_OWN_TITLE_PLACEHOLDER = "Be present after work";
const WRITE_OWN_BEHAVIOR_PLACEHOLDER =
  "I will put my phone away for the first 30 minutes after I get home.";
const MAKE_IT_YOUR_OWN_HELPER =
  "Coach Pat will text you about this goal. You can use the recommendation as-is or tweak it so it sounds exactly right.";

const GENERATE_FAILURE_MESSAGE =
  "Could not generate more options right now. Pick a recommendation or make it your own.";

function strFromSaved(v: string | null | undefined): string {
  return typeof v === "string" ? v : "";
}

const fieldClass =
  "w-full rounded-lg border border-gray-300 bg-white p-4 text-sm text-gray-900 placeholder:text-gray-500";

/** Keeps a short name the member already typed. Otherwise uses the stored name. */
export function shortNameWhenStartingFromCurrentGoal(
  typedTitle: string,
  storedTitle: string | null | undefined
): string {
  const typed = typedTitle.trim();
  if (typed && typed !== "Keep current goal") return typedTitle;
  return strFromSaved(storedTitle).trim();
}

export type GoalBuilderCopy = {
  focusAreaPrompt?: string;
  recommendedGoalsTitle?: string;
  recommendedGoalsHelper?: string;
  makeItYourOwnTitle?: string;
  makeItYourOwnHelper?: string;
  continueLabel?: string;
  backLabel?: string;
};

/** Transient app-edit builder state (parent-owned; not persisted to DB). */
export type GoalBuilderAppEditDraft = {
  selectedAreaId: GoalAreaId | "";
  title: string;
  behaviorStatement: string;
  showAllFocusAreas: boolean;
  generatedGoals: { title: string; behaviorStatement: string }[];
  weakAccept: boolean;
  warnMessage: string | null;
  /** App edit only. The current goal already has its area and id. */
  startedFromCurrentGoal?: boolean;
  cadence?: "daily" | "non_daily";
};

export type GoalBuilderClientProps = {
  mode: "onboarding" | "app_edit";
  identityAnchor?: string | null;
  personalizationContext?: GoalPersonalizationInput;
  generateEndpoint?: string;
  initialTitle?: string | null;
  initialBehaviorStatement?: string | null;
  /** Restores focus area selection (onboarding resume/testing only). */
  initialSelectedAreaId?: GoalAreaId | "" | null;
  initialSelectedTemplateId?: string | null;
  initialIntakeOrigin?: OnboardingGoalIntakeOrigin | null;
  initialWarnMessage?: string | null;
  initialWeakAccept?: boolean;
  /** Onboarding only. Facts loaded by My Current Goal, sent back with the save. */
  onboardingSaveStart?: OnboardingGoalSaveStart | null;
  /** App edit: live active bar — display only, not preloaded into editor. */
  initialLiveBehaviorStatement?: string | null;
  /** App edit: stored short name, used only by Start from current goal. */
  currentTitle?: string | null;
  /** App edit: stored agreement. Omitted means every day. */
  currentCadence?: "daily" | "non_daily" | null;
  /** Add and edit forms. Onboarding leaves this off. */
  showCadenceChoice?: boolean;
  effectiveCoachingAsk?: string | null;
  backHref: string;
  copy?: GoalBuilderCopy;
  /** App edit: restore transient builder state when remounting (e.g. chapter Back). */
  appEditDraft?: GoalBuilderAppEditDraft | null;
  /** App edit: sync transient builder state to parent on change. */
  onAppEditDraftChange?: (draft: GoalBuilderAppEditDraft) => void;
  /** App edit: called when builder validation passes with a new goal candidate. */
  onGoalReady?: (payload: {
    title: string;
    behaviorStatement: string;
    cadence?: "daily" | "non_daily";
  }) => void;
};

export default function GoalBuilderClient({
  mode,
  identityAnchor,
  personalizationContext = {},
  generateEndpoint,
  initialTitle,
  initialBehaviorStatement,
  initialSelectedAreaId = "",
  initialSelectedTemplateId = null,
  initialIntakeOrigin = "user_written",
  initialWarnMessage = null,
  initialWeakAccept = false,
  onboardingSaveStart = null,
  initialLiveBehaviorStatement,
  currentTitle = null,
  currentCadence = null,
  showCadenceChoice = false,
  effectiveCoachingAsk,
  backHref,
  copy = {},
  appEditDraft = null,
  onAppEditDraftChange,
  onGoalReady,
}: GoalBuilderClientProps): ReactElement {
  const router = useRouter();
  const isAppEdit = mode === "app_edit";
  const anchor = strFromSaved(identityAnchor);
  const anchorLower = anchor.toLowerCase();
  const liveBar = strFromSaved(initialLiveBehaviorStatement);

  const resolvedGenerateEndpoint =
    generateEndpoint ??
    (isAppEdit
      ? "/api/v2/commitment/generate-goal-options"
      : "/api/onboarding/generate-goal-options");

  const focusAreaPrompt =
    copy.focusAreaPrompt ??
    (isAppEdit
      ? "What area should Coach Pat help you practice now?"
      : "Choose one focus area");

  const continueLabel =
    copy.continueLabel ?? (isAppEdit ? "Continue" : "Continue to Daily Texts →");
  const backLabel = copy.backLabel ?? "Back";

  const [showAllFocusAreas, setShowAllFocusAreas] = useState(() =>
    isAppEdit && appEditDraft ? appEditDraft.showAllFocusAreas : false
  );
  const [selectedAreaId, setSelectedAreaId] = useState<GoalAreaId | "">(() =>
    isAppEdit && appEditDraft
      ? appEditDraft.selectedAreaId
      : isAppEdit
        ? ""
        : typeof initialSelectedAreaId === "string"
          ? initialSelectedAreaId
          : ""
  );
  const [title, setTitle] = useState(() =>
    isAppEdit && appEditDraft ? appEditDraft.title : isAppEdit ? "" : strFromSaved(initialTitle)
  );
  const [behaviorStatement, setBehaviorStatement] = useState(() =>
    isAppEdit && appEditDraft
      ? appEditDraft.behaviorStatement
      : isAppEdit
        ? ""
        : strFromSaved(initialBehaviorStatement)
  );
  const [cadence, setCadence] = useState<"daily" | "non_daily">(() => {
    if (appEditDraft?.cadence === "daily" || appEditDraft?.cadence === "non_daily") {
      return appEditDraft.cadence;
    }
    return currentCadence === "non_daily" ? "non_daily" : "daily";
  });
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(() =>
    isAppEdit ? null : initialSelectedTemplateId
  );
  const [intakeOrigin, setIntakeOrigin] = useState<
    "user_written" | "generated" | "template" | "recommended"
  >(() => (isAppEdit ? "user_written" : initialIntakeOrigin ?? "user_written"));
  const [generatedGoals, setGeneratedGoals] = useState<
    { title: string; behaviorStatement: string }[]
  >(() => (isAppEdit && appEditDraft ? appEditDraft.generatedGoals : []));
  const [generating, setGenerating] = useState(false);
  const [weakAccept, setWeakAccept] = useState(() =>
    isAppEdit && appEditDraft ? appEditDraft.weakAccept : initialWeakAccept
  );
  const [startedFromCurrentGoal, setStartedFromCurrentGoal] = useState(
    () => isAppEdit && appEditDraft?.startedFromCurrentGoal === true
  );
  const [warnMessage, setWarnMessage] = useState<string | null>(() =>
    isAppEdit && appEditDraft ? appEditDraft.warnMessage : (initialWarnMessage ?? null)
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generationEpoch = useRef(0);
  const manualEpoch = useRef(0);
  const generationLock = useRef(false);
  const generationController = useRef<AbortController | null>(null);
  const interactionNoted = useRef(false);

  const focusAreas = useMemo(
    () => getVisibleFocusAreas(anchorLower, showAllFocusAreas),
    [anchorLower, showAllFocusAreas]
  );

  const recommendations = useMemo(
    () =>
      selectedAreaId && selectedAreaId.length > 0
        ? buildRecommendedGoalsForArea(selectedAreaId, {
            ...personalizationContext,
            identityAnchor: anchor,
          })
        : [],
    [selectedAreaId, anchor, personalizationContext]
  );

  const displayGoals = generatedGoals.length > 0 ? generatedGoals : recommendations;

  function buildAppEditDraftSnapshot(): GoalBuilderAppEditDraft {
    return {
      selectedAreaId,
      title,
      behaviorStatement,
      showAllFocusAreas,
      generatedGoals,
      weakAccept,
      warnMessage,
      startedFromCurrentGoal,
      cadence,
    };
  }

  const currentGoalKeepsItsArea = isAppEdit && startedFromCurrentGoal;

  function runValidation(): { blocked: boolean; code: OnboardingDiagnosticErrorCode | null } {
    setError(null);
    setWarnMessage(null);

    if (!selectedAreaId && !currentGoalKeepsItsArea) {
      setError("Choose a focus area.");
      return { blocked: true, code: "missing_focus" };
    }

    const titleTier = validateGoalTitleTiered(title, { intakeWeakAccept: weakAccept });
    if (titleTier.tier === "block") {
      setError(titleTier.error ?? "Fix the goal name.");
      return { blocked: true, code: "invalid_title" };
    }
    if (titleTier.tier === "warn" && !weakAccept) {
      setWarnMessage(titleTier.error ?? "This goal may be hard for Coach Pat to check daily.");
      return { blocked: true, code: "invalid_title" };
    }

    const behaviorTier = validateGoalBehaviorTiered(behaviorStatement, {
      intakeWeakAccept: weakAccept,
    });
    if (behaviorTier.tier === "block") {
      setError(behaviorTier.error ?? "Fix the daily behavior.");
      return { blocked: true, code: "invalid_behavior" };
    }
    if (behaviorTier.tier === "warn" && !weakAccept) {
      setWarnMessage(
        behaviorTier.error ??
          validateBehaviorStatementIntake(behaviorStatement) ??
          "Make this more specific."
      );
      return { blocked: true, code: "invalid_behavior" };
    }

    const titleErr = validateCommitmentTitleIntake(title);
    if (titleErr) {
      setError(titleErr);
      return { blocked: true, code: "invalid_title" };
    }

    const behaviorErr = validateBehaviorStatementIntake(behaviorStatement);
    if (behaviorErr && !weakAccept) {
      setWarnMessage(behaviorErr);
      return { blocked: true, code: "invalid_behavior" };
    }

    return { blocked: false, code: null };
  }

  function noteInteraction() {
    if (isAppEdit || interactionNoted.current) return;
    interactionNoted.current = true;
    reportOnboardingClient({
      step: "goal",
      outcome: "interaction_started",
      attemptId: newOnboardingAttemptId(),
    });
  }

  function discardInFlightGeneration() {
    generationEpoch.current += 1;
    manualEpoch.current += 1;
    generationLock.current = false;
    generationController.current?.abort();
    generationController.current = null;
    setGenerating(false);
  }

  async function handleGenerateMore() {
    if (generationLock.current) return;
    if (!selectedAreaId) {
      setError("Choose a focus area first.");
      return;
    }
    generationLock.current = true;
    noteInteraction();
    const epoch = ++generationEpoch.current;
    const manualAtStart = manualEpoch.current;
    const bounded = !isAppEdit;
    const attemptId = bounded ? newOnboardingAttemptId() : null;
    const noteGeneration = (
      outcome:
        | "generation_attempted"
        | "generation_succeeded"
        | "generation_failed"
        | "generation_timed_out"
        | "generation_fallback_used",
      errorCode: "none" | "generation_failed" | "timed_out" = "none"
    ) => {
      if (!attemptId) return;
      reportOnboardingClient({ step: "goal", outcome, errorCode, attemptId });
    };
    const controller = bounded ? new AbortController() : null;
    generationController.current = controller;
    const timer =
      controller == null
        ? null
        : window.setTimeout(() => controller.abort(), ONBOARDING_GENERATION_CLIENT_DEADLINE_MS);
    setGenerating(true);
    setError(null);
    noteGeneration("generation_attempted");
    try {
      const res = await fetch(resolvedGenerateEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(bounded && attemptId
            ? {
                ...onboardingDiagnosticHeaders(attemptId),
                "x-onboarding-generation-deadline": "1",
              }
            : {}),
        },
        credentials: "include",
        signal: controller?.signal,
        body: JSON.stringify({ selected_area_id: selectedAreaId }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        options?: unknown;
        source?: unknown;
      };
      if (epoch !== generationEpoch.current || manualEpoch.current !== manualAtStart) return;
      if (!res.ok) {
        noteGeneration("generation_failed", "generation_failed");
        setError(GENERATE_FAILURE_MESSAGE);
        return;
      }
      const options = sanitizeGoalOptions(
        Array.isArray(data.options) ? data.options : [],
        anchor,
        5
      );
      if (epoch !== generationEpoch.current || manualEpoch.current !== manualAtStart) return;
      if (options.length === 0) {
        noteGeneration("generation_failed", "generation_failed");
        setError(GENERATE_FAILURE_MESSAGE);
        return;
      }
      if (data.source === "fallback") noteGeneration("generation_fallback_used");
      else if (data.source === "model") noteGeneration("generation_succeeded");
      setGeneratedGoals(options);
      setIntakeOrigin("generated");
    } catch {
      if (epoch !== generationEpoch.current || manualEpoch.current !== manualAtStart) return;
      if (controller?.signal.aborted) noteGeneration("generation_timed_out", "timed_out");
      else noteGeneration("generation_failed", "generation_failed");
      setError(GENERATE_FAILURE_MESSAGE);
    } finally {
      if (timer != null) window.clearTimeout(timer);
      if (epoch === generationEpoch.current) {
        generationLock.current = false;
        generationController.current = null;
        setGenerating(false);
      }
    }
  }

  function applyGoal(
    g: { title: string; behaviorStatement: string; templateId?: string | null },
    origin: "recommended" | "template" | "generated"
  ) {
    discardInFlightGeneration();
    setTitle(g.title);
    setBehaviorStatement(g.behaviorStatement);
    setSelectedTemplateId(g.templateId ?? null);
    setIntakeOrigin(origin);
    setGeneratedGoals([]);
    setWarnMessage(null);
    setWeakAccept(false);
  }

  function startFromCurrentGoal() {
    if (!liveBar) return;
    setTitle((current) => shortNameWhenStartingFromCurrentGoal(current, currentTitle));
    setBehaviorStatement(liveBar);
    setIntakeOrigin("user_written");
    setSelectedTemplateId(null);
    setGeneratedGoals([]);
    setWarnMessage(null);
    setWeakAccept(false);
    setStartedFromCurrentGoal(true);
  }

  function selectFocusArea(id: GoalFocusAreaId) {
    noteInteraction();
    setSelectedAreaId(id);
    setGeneratedGoals([]);
    setError(null);
  }

  useEffect(() => {
    if (isAppEdit) return;
    reportOnboardingClient({
      step: "goal",
      outcome: "client_initialized",
      attemptId: newOnboardingAttemptId(),
    });
    return () => {
      generationEpoch.current += 1;
      generationController.current?.abort();
    };
  }, [isAppEdit]);

  async function handleContinue() {
    if (saving) return;

    const attemptId = isAppEdit ? null : newOnboardingAttemptId();
    if (attemptId) {
      reportOnboardingClient({
        step: "goal",
        outcome: "submission_attempted",
        attemptId,
      });
    }

    const { blocked, code } = runValidation();
    if (blocked) {
      if (attemptId) {
        reportOnboardingClient({
          step: "goal",
          outcome: "validation_blocked",
          errorCode: code ?? "invalid_input",
          attemptId,
        });
      }
      return;
    }

    const normalizedTitle = normalizeIntakeWhitespace(title);
    const normalizedBehavior = normalizeIntakeWhitespace(behaviorStatement);

    if (isAppEdit) {
      const behaviorSame =
        Boolean(liveBar) && normalizedBehavior === normalizeIntakeWhitespace(liveBar ?? "");
      const titleSame = normalizedTitle === normalizeIntakeWhitespace(currentTitle ?? "");
      const storedCadence = currentCadence === "non_daily" ? "non_daily" : "daily";
      const cadenceSame = !showCadenceChoice || cadence === storedCadence;
      if (behaviorSame && titleSame && cadenceSame) {
        setError("Change the short name, the action, or how often you agreed to do it.");
        return;
      }
      onAppEditDraftChange?.(buildAppEditDraftSnapshot());
      onGoalReady?.({
        title: normalizedTitle,
        behaviorStatement: normalizedBehavior,
        ...(showCadenceChoice ? { cadence } : {}),
      });
      return;
    }

    const payload = {
      commitment_title: normalizedTitle,
      behavior_statement: normalizedBehavior,
      selected_area_id: selectedAreaId,
      selected_template_id: selectedTemplateId,
      intake_origin: intakeOrigin,
      intake_weak_accept: weakAccept,
      ...(onboardingSaveStart
        ? onboardingGoalSaveStartPayload(onboardingSaveStart)
        : { save_contract: "sob-onboarding-v2" }),
    };

    setSaving(true);
    try {
      const res = await fetch("/api/onboarding/commitment", {
        method: "PUT",
        headers: attemptId
          ? onboardingDiagnosticHeaders(attemptId)
          : { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        setError(typeof data?.error === "string" ? data.error : "Something went wrong.");
        setSaving(false);
        return;
      }

      if (
        data?.ok !== true ||
        typeof data.commitmentId !== "string" ||
        !isOnboardingGoalUuid(data.commitmentId) ||
        ((onboardingSaveStart?.kind === "existing" || onboardingSaveStart?.kind === "repair") &&
          data.commitmentId !== onboardingSaveStart.commitmentId)
      ) {
        setError("Reload My Current Goal and try again.");
        setSaving(false);
        return;
      }

      if (attemptId) {
        reportOnboardingClient({
          step: "goal",
          outcome: "step_advanced",
          attemptId,
        });
      }
      router.push("/onboarding/sms");
      router.refresh();
    } catch {
      if (attemptId) {
        reportOnboardingClient({
          step: "goal",
          outcome: "client_error",
          errorCode: "request_failed",
          attemptId,
        });
      }
      setError("Something went wrong.");
      setSaving(false);
    }
  }

  const continueRequirement =
    !(Boolean(selectedAreaId) || currentGoalKeepsItsArea)
      ? "Choose a focus area before continuing."
      : title.trim().length === 0
        ? "Add a short name for this goal before continuing."
        : behaviorStatement.trim().length === 0
          ? "Add what you agreed to do before continuing."
          : warnMessage && !weakAccept
            ? "Confirm this goal, or edit it, before continuing."
            : null;
  const canContinue = continueRequirement == null;

  return (
    <div className="space-y-8 text-gray-900">
      {isAppEdit && liveBar ? (
        <div className="rounded-lg border border-gray-100 bg-gray-50/80 p-4 text-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
            Current live goal
          </p>
          <p className="mt-2 font-medium leading-relaxed text-gray-900">{liveBar}</p>
          {effectiveCoachingAsk ? (
            <p className="mt-3 text-[var(--muted)]">
              <span className="font-medium text-gray-900">Today&apos;s check-in bar: </span>
              {effectiveCoachingAsk}
            </p>
          ) : null}
          <p className="mt-3 text-xs leading-relaxed text-gray-600">
            Your past proof stays in Victory Room. Pick a new practice below, or start from your
            current bar.
          </p>
          <button
            type="button"
            onClick={startFromCurrentGoal}
            className="mt-3 text-sm font-medium text-gray-900 underline underline-offset-2"
          >
            Start from current goal
          </button>
        </div>
      ) : null}

      <div>
        <p className="mb-3 text-sm font-semibold text-gray-900">{focusAreaPrompt}</p>
        <div className="flex flex-wrap gap-2">
          {focusAreas.map((area) => (
            <button
              key={area.id}
              type="button"
              onClick={() => selectFocusArea(area.id)}
              className={[
                "rounded-lg border px-3 py-2 text-sm",
                selectedAreaId === area.id
                  ? "border-[var(--brand)] bg-[var(--brand)] text-white"
                  : "border-gray-300 bg-white text-gray-900",
              ].join(" ")}
            >
              {area.label}
            </button>
          ))}
          {!showAllFocusAreas ? (
            <button
              type="button"
              onClick={() => setShowAllFocusAreas(true)}
              className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900"
            >
              Show more
            </button>
          ) : null}
        </div>
      </div>

      {displayGoals.length > 0 ? (
        <div>
          <p className="mb-1 text-sm font-semibold text-gray-900">
            {copy.recommendedGoalsTitle ?? "Recommended goals"}
          </p>
          <p className="mb-3 text-xs text-gray-600">
            {copy.recommendedGoalsHelper ?? "Choose one Coach Pat can hold you to."}
          </p>
          <ul className="space-y-2">
            {(generatedGoals.length > 0 ? generatedGoals : recommendations).map((g) => {
              const isGenerated = generatedGoals.length > 0;
              const rec = !isGenerated ? (g as (typeof recommendations)[number]) : null;
              return (
                <li key={`${g.title}-${g.behaviorStatement}`}>
                  <button
                    type="button"
                    onClick={() =>
                      applyGoal(
                        {
                          title: g.title,
                          behaviorStatement: g.behaviorStatement,
                          templateId: rec?.templateId ?? null,
                        },
                        isGenerated ? "generated" : rec?.templateId ? "template" : "recommended"
                      )
                    }
                    className={[
                      "w-full rounded-lg border border-gray-300 bg-white p-4 text-left text-gray-900 hover:bg-gray-50",
                      title === g.title && behaviorStatement === g.behaviorStatement
                        ? "border-2 border-[var(--brand)]"
                        : "",
                    ].join(" ")}
                  >
                    <p className="font-medium text-gray-900">{g.title}</p>
                    <p className="mt-1 text-sm text-gray-600">{g.behaviorStatement}</p>
                  </button>
                </li>
              );
            })}
          </ul>
          {selectedAreaId ? (
            <button
              type="button"
              onClick={handleGenerateMore}
              disabled={generating}
              className="mt-3 text-sm font-medium text-gray-900 underline disabled:opacity-50"
            >
              {generating ? "Generating…" : "Generate more options"}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="space-y-4 border-t pt-6">
        <p className="text-sm font-semibold text-gray-900">
          {copy.makeItYourOwnTitle ?? "Make it your own"}
        </p>
        <p className="text-xs text-gray-600">
          {copy.makeItYourOwnHelper ?? MAKE_IT_YOUR_OWN_HELPER}
        </p>
        <input
          type="text"
          value={title}
          onFocus={noteInteraction}
          onChange={(e) => {
            noteInteraction();
            discardInFlightGeneration();
            setTitle(e.target.value);
            setIntakeOrigin("user_written");
            setSelectedTemplateId(null);
          }}
          className={fieldClass}
          placeholder={WRITE_OWN_TITLE_PLACEHOLDER}
          aria-label="Short name for this goal"
        />
        <textarea
          value={behaviorStatement}
          onChange={(e) => {
            discardInFlightGeneration();
            setBehaviorStatement(e.target.value);
            setIntakeOrigin("user_written");
          }}
          rows={4}
          className={fieldClass}
          placeholder={WRITE_OWN_BEHAVIOR_PLACEHOLDER}
          aria-label="What you agreed to do"
        />
        {showCadenceChoice ? (
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold text-gray-900">How often did you agree to do this?</legend>
            <label className="flex min-h-11 items-center gap-2 text-sm text-gray-900">
              <input
                type="radio"
                name="goal-cadence"
                checked={cadence === "daily"}
                onChange={() => setCadence("daily")}
              />
              Every day
            </label>
            <label className="flex min-h-11 items-center gap-2 text-sm text-gray-900">
              <input
                type="radio"
                name="goal-cadence"
                checked={cadence === "non_daily"}
                onChange={() => setCadence("non_daily")}
              />
              Not every day
            </label>
          </fieldset>
        ) : null}
      </div>

      {warnMessage ? (
        <UseMineAnywayPanel
          message={warnMessage}
          checked={weakAccept}
          onChange={setWeakAccept}
        />
      ) : null}

      {error ? <p className="text-sm text-red-600">{error}</p> : null}

      <div className="flex gap-4">
        <Link href={backHref} className="goal-form-link text-sm font-medium text-gray-900 underline">
          {backLabel}
        </Link>
        <div className="flex-1 space-y-2">
          <button
            type="button"
            onClick={handleContinue}
            disabled={saving || !canContinue}
            className="min-h-11 w-full rounded-md bg-[var(--brand)] py-3 font-semibold text-white disabled:opacity-50"
          >
            {saving ? "Saving…" : continueLabel}
          </button>
          {!saving && continueRequirement ? (
            <p className="text-sm text-gray-600">{continueRequirement}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Alias for static test imports that grep component source strings. */
export { GENERATE_FAILURE_MESSAGE, MAKE_IT_YOUR_OWN_HELPER };
