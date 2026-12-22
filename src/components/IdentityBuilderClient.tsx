"use client";

import type { ReactElement } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  newOnboardingAttemptId,
  onboardingDiagnosticHeaders,
  reportOnboardingClient,
} from "@/lib/onboarding-journey-diagnostics-client";
import {
  countSelectedIngredients,
  IDENTITY_INGREDIENTS,
  IDENTITY_INGREDIENT_OTHER_ID,
  getMutualExclusiveGroupMembers,
  MAX_IDENTITY_INGREDIENTS,
  normalizeIngredientIds,
  toggleIdentityIngredient,
} from "@/lib/onboarding-identity-templates";
import {
  buildImportantPeopleFromFields,
  buildOnboardingPeopleSaveIntent,
  importantPeopleFieldsFromRows,
  isGenericWeakIdentityAnchor,
  showsGrandkidsNamesField,
  showsKidsNamesField,
  ONBOARDING_TEAM_NAME_MAX,
  showsLeadServeField,
  showsSpouseNameField,
  WEAK_IDENTITY_PROMPT,
  WEAK_IDENTITY_SUGGESTIONS,
  type ImportantPeopleFieldValues,
  type ImportantPersonRow,
  type OnboardingPeopleFieldKey,
} from "@/lib/onboarding-identity-ui";
import { ONBOARDING_GENERATION_CLIENT_DEADLINE_MS } from "@/lib/onboarding-generation-deadlines";
import {
  isOnboardingGoalUuid,
  normalizeOnboardingGoalText,
  onboardingIdentitySaveStartPayload,
  type OnboardingIdentitySaveStart,
} from "@/lib/onboarding-review-revision";
import { V2_IDENTITY_ANCHOR_MAX_CHARS } from "@/lib/v2-identity-anchor-validation";

const WRITE_OWN_PLACEHOLDER =
  "I am committed to being a steady presence for my family and a consistent leader for my organization.";

export const GENERATION_FAILURE_ESCAPE_MESSAGE =
  "Coach Pat couldn't generate options right now. You can still write your own.";

export const EDIT_GENERATED_OPTION_LABEL = "Edit this below";

export const ONBOARDING_IDENTITY_LENGTH_ERROR = "Keep your identity to 220 characters.";
export const ONBOARDING_IDENTITY_AMBIGUOUS_ERROR =
  "We couldn’t confirm whether your identity was saved. You can retry the same save.";
export const ONBOARDING_IDENTITY_AMBIGUOUS_RELOAD =
  "We still couldn’t confirm whether your identity was saved. Reload My Identity to see the saved state.";
export const ONBOARDING_IDENTITY_SAVED_MESSAGE = "Your identity is saved.";
export const ONBOARDING_IDENTITY_RELOAD_DISCARD =
  "Reloading discards unsaved changes on this page.";
export const ONBOARDING_IDENTITY_STALE_MESSAGE =
  "This page is out of date. Reload My Identity to continue.";
export const ONBOARDING_GOAL_HREF = "/onboarding/commitment";
export const ONBOARDING_AUTHORITATIVE_CONTINUE_HREF = "/onboarding";
export const ONBOARDING_IDENTITY_SAVE_DEADLINE_MS = 30_000;
export const ONBOARDING_COMPLETED_CODE = "onboarding_completed";
export const ONBOARDING_IDENTITY_COMPLETED_MESSAGE =
  "Use Edit identity in Victory Room to update your identity.";
export const ONBOARDING_IDENTITY_ACCOUNT_EXIT = "Leave this page";

type OnboardingConflictCode = "stale" | "unsafe" | "account_deletion_blocked";

function isOnboardingConflictCode(value: unknown): value is OnboardingConflictCode {
  return value === "stale" || value === "unsafe" || value === "account_deletion_blocked";
}

function onboardingCanonicalIdentity(input: string): string {
  return normalizeOnboardingGoalText(input);
}

function onboardingIdentityExceedsLimit(input: string): boolean {
  return onboardingCanonicalIdentity(input).length > V2_IDENTITY_ANCHOR_MAX_CHARS;
}

function normalizeText(input: string): string {
  return input.trim().replace(/\s+/g, " ");
}

function normalizeOnboardingFormText(input: string, onboarding: boolean): string {
  return onboarding ? normalizeOnboardingGoalText(input) : normalizeText(input);
}

function strFromSaved(v: string | null | undefined): string {
  return typeof v === "string" ? v : "";
}

export type IdentityBuilderInitial = {
  initialPreferredName?: string | null;
  initialIdentityAnchor?: string | null;
  initialIngredientIds?: string[];
  initialOtherText?: string | null;
  initialImportantPeople?: ImportantPersonRow[];
  initialGeneratedOptions?: string[];
  initialEditorMode?: "closed" | "write-own" | "edit";
  initialGenerationFailed?: boolean;
  initialIntakeOrigin?: "user_written" | "generated" | "template";
  initialUseMineAnyway?: boolean;
};

export type IdentityBuilderCopy = {
  nameSectionTitle?: string;
  nameSectionHelper?: string;
  identityTitle?: string;
  identityIntro?: string;
  identityHelper?: string;
};

export type IdentityBuilderClientProps = IdentityBuilderInitial & {
  mode: "onboarding" | "app_edit";
  saveEndpoint: string;
  saveMethod?: "POST" | "PUT";
  onboardingSaveStart?: OnboardingIdentitySaveStart | null;
  generateEndpoint?: string;
  backHref: string;
  continueLabel: string;
  backLabel?: string;
  copy?: IdentityBuilderCopy;
  expectedActiveVersionId?: string | null;
  onSaveSuccess: (result: {
    versionId?: string;
    identity_anchor_text?: string;
  }) => void | Promise<void>;
};

const DEFAULT_COPY: Required<IdentityBuilderCopy> = {
  nameSectionTitle: "What should Coach Pat call you?",
  nameSectionHelper:
    "Use your first name or a nickname. This is how Coach Pat will address you in texts.",
  identityTitle: "My Identity",
  identityIntro: "Let's build the identity statement Coach Pat will hold you to.",
  identityHelper:
    "Choose what matters most right now. Coach Pat will help turn it into one clear line.",
};

const APP_EDIT_DEFAULT_COPY: Partial<IdentityBuilderCopy> = {
  identityIntro: "Update the identity statement Coach Pat will hold you to.",
  identityHelper:
    "Adjust what matters most right now. Your current goal stays the same unless you choose to change it after saving.",
};

export function IdentityBuilderClient({
  mode,
  saveEndpoint,
  saveMethod = "POST",
  onboardingSaveStart = null,
  generateEndpoint = "/api/onboarding/generate-identity-options",
  backHref,
  continueLabel,
  backLabel = "Back",
  copy: copyOverrides,
  expectedActiveVersionId,
  onSaveSuccess,
  initialPreferredName,
  initialIdentityAnchor,
  initialIngredientIds = [],
  initialOtherText = null,
  initialImportantPeople = [],
  initialGeneratedOptions = [],
  initialEditorMode = "closed",
  initialGenerationFailed = false,
  initialIntakeOrigin,
  initialUseMineAnyway,
}: IdentityBuilderClientProps): ReactElement {
  const modeCopy = mode === "app_edit" ? APP_EDIT_DEFAULT_COPY : {};
  const copy = { ...DEFAULT_COPY, ...modeCopy, ...copyOverrides };

  const resumeIdentity = strFromSaved(initialIdentityAnchor);

  const [preferredName, setPreferredName] = useState(() =>
    strFromSaved(initialPreferredName)
  );
  const [ingredientIds, setIngredientIds] = useState<string[]>(() =>
    normalizeIngredientIds(initialIngredientIds)
  );
  const [otherText, setOtherText] = useState(() => strFromSaved(initialOtherText));
  const [identityAnchor, setIdentityAnchor] = useState(() => resumeIdentity);
  const [peopleFields, setPeopleFields] = useState<ImportantPeopleFieldValues>(() =>
    importantPeopleFieldsFromRows(initialImportantPeople)
  );
  const [initialPeopleFields] = useState<ImportantPeopleFieldValues>(() =>
    importantPeopleFieldsFromRows(initialImportantPeople)
  );
  const [initialImportantPeopleRows] = useState(initialImportantPeople);
  const [peopleFieldNotice, setPeopleFieldNotice] = useState<{
    field: OnboardingPeopleFieldKey;
    error: string;
    ambiguous: boolean;
  } | null>(null);

  const [generatedOptions, setGeneratedOptions] = useState<string[]>(initialGeneratedOptions);
  const [generating, setGenerating] = useState(false);
  const [hasGeneratedOnce, setHasGeneratedOnce] = useState(initialGeneratedOptions.length > 0);
  const [selectedGeneratedOption, setSelectedGeneratedOption] = useState<string | null>(() =>
    resumeIdentity && initialGeneratedOptions.includes(resumeIdentity) ? resumeIdentity : null
  );
  const [editorMode, setEditorMode] = useState<"closed" | "write-own" | "edit">(
    initialEditorMode
  );
  const [intakeOrigin, setIntakeOrigin] = useState<"user_written" | "generated" | "template">(
    initialIntakeOrigin ?? (resumeIdentity ? "generated" : "user_written")
  );
  const [weakAccept, setWeakAccept] = useState(initialUseMineAnyway === true);
  const [showWeakPanel, setShowWeakPanel] = useState(false);
  const [generationFailed, setGenerationFailed] = useState(initialGenerationFailed);

  const identityEditorRef = useRef<HTMLTextAreaElement>(null);
  const pendingGeneratedEditorFocus = useRef(false);
  const generationEpoch = useRef(0);
  const manualEpoch = useRef(0);
  const generationLock = useRef(false);
  const generationController = useRef<AbortController | null>(null);
  const interactionNoted = useRef(false);
  const saveLock = useRef(false);
  const identitySavedRef = useRef(false);
  const capturedSavePayload = useRef<Record<string, unknown> | null>(null);
  const capturedSaveAnchor = useRef<string | null>(null);
  const ambiguousRetryUsed = useRef(false);
  const saveEpoch = useRef(0);
  const saveController = useRef<AbortController | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [saving, setSaving] = useState(false);
  const [identitySaved, setIdentitySaved] = useState(false);
  const [ambiguousRetryAvailable, setAmbiguousRetryAvailable] = useState(false);
  const [ambiguousReloadRequired, setAmbiguousReloadRequired] = useState(false);
  const [conflictCode, setConflictCode] = useState<OnboardingConflictCode | null>(null);
  const [completedOnboardingBlocked, setCompletedOnboardingBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ingredientLimitNotice, setIngredientLimitNotice] = useState(false);

  const onboardingFormLocked =
    mode === "onboarding" &&
    (saving ||
      identitySaved ||
      ambiguousRetryAvailable ||
      ambiguousReloadRequired ||
      conflictCode != null ||
      completedOnboardingBlocked);

  const importantPeople = useMemo(
    () => buildImportantPeopleFromFields(ingredientIds, peopleFields),
    [ingredientIds, peopleFields]
  );

  const showOtherField = ingredientIds.includes(IDENTITY_INGREDIENT_OTHER_ID);
  const showKidsField = showsKidsNamesField(ingredientIds);
  const showSpouseField = showsSpouseNameField(ingredientIds);
  const showGrandkidsField = showsGrandkidsNamesField(ingredientIds);
  const showLeadServeField = showsLeadServeField(ingredientIds);
  const showImportantPeopleSection =
    showKidsField || showSpouseField || showGrandkidsField || showLeadServeField;

  const selectedIngredientCount = useMemo(
    () => countSelectedIngredients(ingredientIds),
    [ingredientIds]
  );

  const hasFinalIdentity =
    normalizeOnboardingFormText(identityAnchor, mode === "onboarding").length > 0;
  const showGeneratedOptions = generatedOptions.length > 0;
  const showPostGenerateActions = hasGeneratedOnce && showGeneratedOptions;
  const showGenerationFailureEscape = generationFailed && !showGeneratedOptions;
  const showEditorTextarea = editorMode === "write-own" || editorMode === "edit";
  const showResumeIdentity =
    resumeIdentity.length > 0 &&
    !showGeneratedOptions &&
    !showEditorTextarea &&
    editorMode === "closed";

  const continueRequirement = !normalizeOnboardingFormText(preferredName, mode === "onboarding")
    ? "Add what Coach Pat should call you before continuing."
    : !hasFinalIdentity
      ? "Choose or write an identity statement before continuing."
      : mode === "onboarding" && onboardingIdentityExceedsLimit(identityAnchor)
        ? ONBOARDING_IDENTITY_LENGTH_ERROR
        : showWeakPanel && !weakAccept
          ? "Confirm this identity, or edit it, before continuing."
          : null;

  const canContinue = continueRequirement == null;

  useEffect(() => {
    if (mode !== "onboarding") return;
    reportOnboardingClient({
      step: "identity",
      outcome: "client_initialized",
      attemptId: newOnboardingAttemptId(),
    });
    return () => {
      generationEpoch.current += 1;
      generationController.current?.abort();
      saveEpoch.current += 1;
      if (saveTimer.current != null) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      saveController.current?.abort();
      saveController.current = null;
    };
  }, [mode]);

  function noteInteraction() {
    if (mode !== "onboarding" || interactionNoted.current) return;
    interactionNoted.current = true;
    reportOnboardingClient({
      step: "identity",
      outcome: "interaction_started",
      attemptId: newOnboardingAttemptId(),
    });
  }

  useEffect(() => {
    if (!pendingGeneratedEditorFocus.current || editorMode !== "edit") return;
    pendingGeneratedEditorFocus.current = false;
    const el = identityEditorRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.focus({ preventScroll: true });
    });
  }, [editorMode]);

  function toggleIngredient(id: string) {
    if (onboardingFormLocked) return;
    setIngredientLimitNotice(false);
    const { next, limitReached } = toggleIdentityIngredient(ingredientIds, id);
    if (limitReached) {
      setIngredientLimitNotice(true);
      return;
    }
    setIngredientIds(next);
  }

  function updatePeopleField<K extends keyof ImportantPeopleFieldValues>(
    key: K,
    value: ImportantPeopleFieldValues[K]
  ) {
    if (onboardingFormLocked) return;
    setPeopleFields((prev) => ({ ...prev, [key]: value }));
    setPeopleFieldNotice((prev) => (prev?.field === key ? null : prev));
  }

  function restoreOriginalPeopleField(field: OnboardingPeopleFieldKey) {
    setPeopleFields((prev) => ({ ...prev, [field]: initialPeopleFields[field] }));
    setPeopleFieldNotice(null);
  }

  function markGenerationFailed() {
    setGenerationFailed(true);
    setGeneratedOptions([]);
  }

  function discardInFlightGeneration() {
    generationEpoch.current += 1;
    manualEpoch.current += 1;
    generationLock.current = false;
    generationController.current?.abort();
    generationController.current = null;
    setGenerating(false);
  }

  async function handleGenerate() {
    if (generationLock.current) return;
    if (mode === "onboarding" && (saveLock.current || identitySavedRef.current || onboardingFormLocked)) {
      return;
    }
    generationLock.current = true;
    noteInteraction();
    setError(null);
    setShowWeakPanel(false);
    setWeakAccept(false);

    const name = normalizeText(preferredName);
    if (!name) {
      generationLock.current = false;
      setError("Add what Coach Pat should call you.");
      return;
    }
    if (ingredientIds.length === 0) {
      generationLock.current = false;
      setError("Choose at least one identity ingredient first.");
      return;
    }

    if (showLeadServeField && peopleFields.leadServeText.trim().length > ONBOARDING_TEAM_NAME_MAX) {
      generationLock.current = false;
      setError("Keep who you lead or serve to 120 characters.");
      return;
    }
    const epoch = ++generationEpoch.current;
    const manualAtStart = manualEpoch.current;
    const attemptId = mode === "onboarding" ? newOnboardingAttemptId() : null;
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
      reportOnboardingClient({ step: "identity", outcome, errorCode, attemptId });
    };
    const controller = mode === "onboarding" ? new AbortController() : null;
    generationController.current = controller;
    const timer =
      controller == null
        ? null
        : window.setTimeout(() => controller.abort(), ONBOARDING_GENERATION_CLIENT_DEADLINE_MS);
    setGenerating(true);
    noteGeneration("generation_attempted");
    try {
      const draftWords =
        resumeIdentity && normalizeText(identityAnchor)
          ? normalizeText(identityAnchor)
          : null;
      const generatePeople = [...importantPeople];
      if (!showLeadServeField) {
        for (const row of initialImportantPeopleRows) {
          if (row.relationship_type === "team_player_staff") {
            generatePeople.push(row);
          }
        }
      }
      const res = await fetch(generateEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(mode === "onboarding"
            ? {
                ...onboardingDiagnosticHeaders(attemptId ?? newOnboardingAttemptId()),
                "x-onboarding-generation-deadline": "1",
              }
            : {}),
        },
        credentials: "include",
        signal: controller?.signal,
        body: JSON.stringify({
          preferred_name: name,
          ingredient_ids: ingredientIds,
          other_text: showOtherField ? otherText.trim() || null : null,
          important_people: generatePeople,
          user_written_words: draftWords,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        options?: unknown;
        source?: unknown;
      };
      if (epoch !== generationEpoch.current || manualEpoch.current !== manualAtStart) return;
      if (!res.ok) {
        noteGeneration("generation_failed", "generation_failed");
        markGenerationFailed();
        return;
      }
      const options = Array.isArray(data.options)
        ? data.options.filter(
            (option): option is string =>
              typeof option === "string" && normalizeText(option).length >= 12
          )
        : [];
      if (epoch !== generationEpoch.current || manualEpoch.current !== manualAtStart) return;
      if (options.length === 0) {
        noteGeneration("generation_failed", "generation_failed");
        markGenerationFailed();
        return;
      }
      if (data.source === "fallback") {
        noteGeneration("generation_fallback_used");
      } else if (data.source === "model") {
        noteGeneration("generation_succeeded");
      }
      setGenerationFailed(false);
      setGeneratedOptions(options);
      setHasGeneratedOnce(true);
      setEditorMode("closed");
    } catch {
      if (epoch !== generationEpoch.current || manualEpoch.current !== manualAtStart) return;
      if (controller?.signal.aborted) {
        noteGeneration("generation_timed_out", "timed_out");
      } else {
        noteGeneration("generation_failed", "generation_failed");
      }
      markGenerationFailed();
    } finally {
      if (timer != null) window.clearTimeout(timer);
      if (epoch === generationEpoch.current) {
        generationLock.current = false;
        generationController.current = null;
        setGenerating(false);
      }
    }
  }

  function useGeneratedOption(option: string) {
    if (onboardingFormLocked) return;
    discardInFlightGeneration();
    setIdentityAnchor(option);
    setSelectedGeneratedOption(option);
    setIntakeOrigin("generated");
    setShowWeakPanel(false);
    setWeakAccept(false);
    if (mode === "onboarding" && onboardingIdentityExceedsLimit(option)) {
      pendingGeneratedEditorFocus.current = true;
      setEditorMode("edit");
      setError(ONBOARDING_IDENTITY_LENGTH_ERROR);
      return;
    }
    setEditorMode("closed");
    setError(null);
  }

  function editGeneratedOption(option: string) {
    if (onboardingFormLocked) return;
    discardInFlightGeneration();
    setIdentityAnchor(option);
    setSelectedGeneratedOption(option);
    setIntakeOrigin("user_written");
    pendingGeneratedEditorFocus.current = true;
    setEditorMode("edit");
    setShowWeakPanel(false);
    setWeakAccept(false);
    if (mode === "onboarding" && onboardingIdentityExceedsLimit(option)) {
      setError(ONBOARDING_IDENTITY_LENGTH_ERROR);
    }
  }

  function startWriteOwn() {
    if (onboardingFormLocked) return;
    noteInteraction();
    discardInFlightGeneration();
    setIdentityAnchor("");
    setSelectedGeneratedOption(null);
    setEditorMode("write-own");
    setIntakeOrigin("user_written");
    setShowWeakPanel(false);
    setWeakAccept(false);
  }

  function startEditSavedIdentity() {
    if (onboardingFormLocked) return;
    discardInFlightGeneration();
    setEditorMode("edit");
    setIntakeOrigin("user_written");
    setShowWeakPanel(false);
  }

  function useSuggestion(suggestion: string) {
    if (onboardingFormLocked) return;
    discardInFlightGeneration();
    setIdentityAnchor(suggestion);
    setSelectedGeneratedOption(null);
    setIntakeOrigin("generated");
    setEditorMode("closed");
    setShowWeakPanel(false);
    setWeakAccept(false);
  }

  function releaseOnboardingSaveLock() {
    if (mode !== "onboarding") return;
    if (identitySavedRef.current) return;
    saveLock.current = false;
  }

  function clearOnboardingSaveTimer() {
    if (saveTimer.current != null) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
  }

  function abortOnboardingSaveWork() {
    clearOnboardingSaveTimer();
    saveController.current?.abort();
    saveController.current = null;
  }

  function onboardingSaveAttemptIsCurrent(epoch: number): boolean {
    return epoch === saveEpoch.current && !identitySavedRef.current;
  }

  function enterOnboardingSavedState() {
    identitySavedRef.current = true;
    saveLock.current = true;
    setIdentitySaved(true);
    setAmbiguousRetryAvailable(false);
    setAmbiguousReloadRequired(false);
    setConflictCode(null);
    setSaving(false);
    setError(null);
  }

  function holdOnboardingAmbiguousOutcome(allowRetry: boolean) {
    saveLock.current = false;
    setSaving(false);
    setAmbiguousRetryAvailable(allowRetry);
    setAmbiguousReloadRequired(!allowRetry);
    setError(
      allowRetry ? ONBOARDING_IDENTITY_AMBIGUOUS_ERROR : ONBOARDING_IDENTITY_AMBIGUOUS_RELOAD
    );
  }

  async function finishVerifiedOnboardingSave(
    result: { versionId?: string; identity_anchor_text?: string },
    attemptId: string | null
  ) {
    enterOnboardingSavedState();
    try {
      await onSaveSuccess(result);
    } catch {
      // Saved state stays visible if navigation throws or returns without leaving.
    }
    if (attemptId) {
      reportOnboardingClient({
        step: "identity",
        outcome: "step_advanced",
        attemptId,
      });
    }
  }

  function onboardingSuccessContractHolds(
    data: {
      versionId?: string;
      identity_anchor_text?: string;
      ok?: boolean;
    },
    submittedAnchor: string
  ): boolean {
    return (
      data?.ok === true &&
      typeof data.versionId === "string" &&
      isOnboardingGoalUuid(data.versionId) &&
      typeof data.identity_anchor_text === "string" &&
      normalizeOnboardingGoalText(data.identity_anchor_text) ===
        normalizeOnboardingGoalText(submittedAnchor) &&
      !(
        onboardingSaveStart?.kind === "existing" &&
        data.versionId !== onboardingSaveStart.versionId
      )
    );
  }

  async function submitCapturedOnboardingSave(args: {
    payload: Record<string, unknown>;
    submittedAnchor: string;
    attemptId: string;
    retry: boolean;
  }) {
    const note = (
      outcome: "submission_attempted" | "client_error" | "step_advanced",
      errorCode: "none" | "request_failed" = "none"
    ) => {
      reportOnboardingClient({
        step: "identity",
        outcome,
        errorCode,
        attemptId: args.attemptId,
      });
    };
    if (args.retry) note("submission_attempted");
    const epoch = ++saveEpoch.current;
    abortOnboardingSaveWork();
    const controller = new AbortController();
    saveController.current = controller;
    const deadline = new Promise<never>((_, reject) => {
      saveTimer.current = setTimeout(() => {
        controller.abort();
        reject(new Error("identity_save_deadline"));
      }, ONBOARDING_IDENTITY_SAVE_DEADLINE_MS);
    });
    void deadline.catch(() => undefined);
    setSaving(true);
    try {
      const fetchPromise = fetch(saveEndpoint, {
        method: saveMethod,
        headers: onboardingDiagnosticHeaders(args.attemptId),
        credentials: "include",
        body: JSON.stringify(args.payload),
        signal: controller.signal,
      });
      void fetchPromise.catch(() => undefined);
      const res = await Promise.race([fetchPromise, deadline]);
      if (!onboardingSaveAttemptIsCurrent(epoch)) return;

      const jsonPromise = Promise.resolve()
        .then(() => res.json())
        .then(
          (value) => value,
          () => ({})
        );
      void jsonPromise.catch(() => undefined);
      const data = (await Promise.race([jsonPromise, deadline])) as {
        error?: string;
        code?: string;
        versionId?: string;
        identity_anchor_text?: string;
        ok?: boolean;
        success?: boolean;
      };
      if (!onboardingSaveAttemptIsCurrent(epoch)) return;

      if (!res.ok) {
        if (res.status === 401) {
          setError("Your session expired. Please sign in again.");
          setSaving(false);
          releaseOnboardingSaveLock();
          return;
        }
        if (res.status === 403 && data?.code === ONBOARDING_COMPLETED_CODE) {
          setCompletedOnboardingBlocked(true);
          setError(
            typeof data.error === "string" && data.error
              ? data.error
              : ONBOARDING_IDENTITY_COMPLETED_MESSAGE
          );
          setSaving(false);
          saveLock.current = true;
          return;
        }
        if (res.status === 409 && isOnboardingConflictCode(data?.code)) {
          setConflictCode(data.code);
          setError(
            typeof data.error === "string" && data.error
              ? data.error
              : data.code === "stale"
                ? ONBOARDING_IDENTITY_STALE_MESSAGE
                : data.code === "account_deletion_blocked"
                  ? "This account cannot save identity right now."
                  : "This identity cannot be changed from onboarding. Reload My Identity or contact support if this continues."
          );
          setSaving(false);
          saveLock.current = true;
          return;
        }
        if (res.status === 409) {
          setConflictCode("stale");
          setError(ONBOARDING_IDENTITY_STALE_MESSAGE);
          setSaving(false);
          saveLock.current = true;
          return;
        }
        if (res.status === 400 && typeof data?.error === "string") {
          const msg = data.error;
          if (msg.toLowerCase().includes("anyway") || msg.includes("specific")) {
            setShowWeakPanel(true);
          } else {
            setError(msg);
          }
          setSaving(false);
          releaseOnboardingSaveLock();
          return;
        }
        note("client_error", "request_failed");
        holdOnboardingAmbiguousOutcome(!args.retry && !ambiguousRetryUsed.current);
        return;
      }

      if (!onboardingSuccessContractHolds(data, args.submittedAnchor)) {
        note("client_error", "request_failed");
        holdOnboardingAmbiguousOutcome(!args.retry && !ambiguousRetryUsed.current);
        return;
      }

      await finishVerifiedOnboardingSave(
        {
          versionId: data.versionId,
          identity_anchor_text: data.identity_anchor_text,
        },
        args.attemptId
      );
    } catch {
      if (!onboardingSaveAttemptIsCurrent(epoch)) return;
      saveEpoch.current += 1;
      abortOnboardingSaveWork();
      note("client_error", "request_failed");
      holdOnboardingAmbiguousOutcome(!args.retry && !ambiguousRetryUsed.current);
    } finally {
      if (saveController.current === controller) {
        clearOnboardingSaveTimer();
        saveController.current = null;
      }
    }
  }

  async function retryIdenticalOnboardingSave() {
    if (mode !== "onboarding") return;
    if (identitySavedRef.current || saveLock.current) return;
    if (!ambiguousRetryAvailable || ambiguousRetryUsed.current) return;
    const payload = capturedSavePayload.current;
    const submittedAnchor = capturedSaveAnchor.current;
    if (!payload || !submittedAnchor) return;
    saveLock.current = true;
    ambiguousRetryUsed.current = true;
    setAmbiguousRetryAvailable(false);
    discardInFlightGeneration();
    await submitCapturedOnboardingSave({
      payload,
      submittedAnchor,
      attemptId: newOnboardingAttemptId(),
      retry: true,
    });
  }

  function reloadAuthoritativeIdentity() {
    window.location.reload();
  }

  async function handleContinue() {
    if (mode === "onboarding") {
      if (
        identitySavedRef.current ||
        saveLock.current ||
        ambiguousRetryAvailable ||
        ambiguousReloadRequired ||
        conflictCode != null ||
        completedOnboardingBlocked
      ) {
        return;
      }
      saveLock.current = true;
      discardInFlightGeneration();
    }
    setError(null);
    const attemptId = mode === "onboarding" ? newOnboardingAttemptId() : null;
    const note = (outcome: "submission_attempted" | "validation_blocked" | "client_error" | "step_advanced", errorCode: "none" | "missing_name" | "missing_anchor" | "weak_anchor" | "invalid_input" | "request_failed" = "none") => {
      if (!attemptId) return;
      reportOnboardingClient({ step: "identity", outcome, errorCode, attemptId });
    };
    note("submission_attempted");

    const name = normalizeOnboardingFormText(preferredName, mode === "onboarding");
    if (!name) {
      setError("Add what Coach Pat should call you.");
      note("validation_blocked", "missing_name");
      releaseOnboardingSaveLock();
      return;
    }

    const anchor = normalizeOnboardingFormText(identityAnchor, mode === "onboarding");
    if (!anchor) {
      setError("Choose or write your identity statement.");
      note("validation_blocked", "missing_anchor");
      releaseOnboardingSaveLock();
      return;
    }

    if (mode === "onboarding" && anchor.length > V2_IDENTITY_ANCHOR_MAX_CHARS) {
      setError(ONBOARDING_IDENTITY_LENGTH_ERROR);
      note("validation_blocked", "invalid_input");
      releaseOnboardingSaveLock();
      return;
    }

    if (isGenericWeakIdentityAnchor(anchor) && !weakAccept) {
      setShowWeakPanel(true);
      note("validation_blocked", "weak_anchor");
      releaseOnboardingSaveLock();
      return;
    }

    const originalPeople =
      mode === "onboarding"
        ? onboardingSaveStart
          ? onboardingSaveStart.importantPeople
          : initialImportantPeopleRows
        : [];
    let onboardingPeople = importantPeople;
    let editedPeopleTypes: string[] = [];
    let replaceImportantPeople = true;
    if (mode === "onboarding") {
      const intent = buildOnboardingPeopleSaveIntent({
        originalPeople: originalPeople as ImportantPersonRow[],
        initialFields: initialPeopleFields,
        currentFields: peopleFields,
        visible: {
          kids: showKidsField,
          spouse: showSpouseField,
          grandkids: showGrandkidsField,
          team: showLeadServeField,
        },
      });
      if (!intent.ok) {
        setPeopleFieldNotice({
          field: intent.field,
          error: intent.error,
          ambiguous: intent.ambiguous,
        });
        setError(intent.error);
        note("validation_blocked", "invalid_input");
        releaseOnboardingSaveLock();
        return;
      }
      onboardingPeople = intent.people;
      editedPeopleTypes = intent.editedTypes;
      replaceImportantPeople = intent.replaceImportantPeople;
      setPeopleFieldNotice(null);
    }
    let appEditPeople = importantPeople;
    if (mode === "app_edit") {
      if (showLeadServeField && peopleFields.leadServeText.trim().length > ONBOARDING_TEAM_NAME_MAX) {
        setError("Keep who you lead or serve to 120 characters.");
        note("validation_blocked", "invalid_input");
        return;
      }
      if (!showLeadServeField) {
        appEditPeople = [...importantPeople];
        for (const row of initialImportantPeopleRows) {
          if (row.relationship_type === "team_player_staff") {
            appEditPeople.push(row);
          }
        }
      }
    }
    const payload: Record<string, unknown> = {
      preferred_name: name,
      identity_anchor_text: anchor,
      ingredient_ids: ingredientIds,
      other_text: showOtherField
        ? otherText.trim() || null
        : mode === "onboarding" && onboardingSaveStart?.kind === "existing"
          ? onboardingSaveStart.otherText
          : null,
      intake_origin: intakeOrigin,
      intake_weak_accept: weakAccept,
      use_mine_anyway: weakAccept,
      important_people: mode === "onboarding" ? onboardingPeople : appEditPeople,
      replace_important_people: mode === "onboarding" ? replaceImportantPeople : true,
    };
    if (mode === "onboarding") {
      payload.edited_important_people_types = editedPeopleTypes;
    }

    if (expectedActiveVersionId) {
      payload.expected_active_version_id = expectedActiveVersionId;
    }

    if (mode === "onboarding") {
      if (!onboardingSaveStart) {
        setError("Reload My Identity and try again.");
        releaseOnboardingSaveLock();
        return;
      }
      Object.assign(payload, onboardingIdentitySaveStartPayload(onboardingSaveStart));
      capturedSavePayload.current = payload;
      capturedSaveAnchor.current = anchor;
      ambiguousRetryUsed.current = false;
      await submitCapturedOnboardingSave({
        payload,
        submittedAnchor: anchor,
        attemptId: attemptId ?? newOnboardingAttemptId(),
        retry: false,
      });
      return;
    }

    setSaving(true);

    try {
      const res = await fetch(saveEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(payload),
      });

      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        versionId?: string;
        identity_anchor_text?: string;
        ok?: boolean;
        success?: boolean;
      };

      if (!res.ok) {
        if (res.status === 401) {
          setError("Your session expired. Please sign in again.");
        } else if (res.status === 409) {
          setError(
            typeof data?.error === "string"
              ? data.error
              : "Your identity was updated elsewhere. Refresh and try again."
          );
        } else if (typeof data?.error === "string") {
          const msg = data.error;
          if (msg.toLowerCase().includes("anyway") || msg.includes("specific")) {
            setShowWeakPanel(true);
          } else {
            setError(msg);
          }
        } else {
          setError("Something went wrong. Please try again.");
        }
        setSaving(false);
        return;
      }

      if (
        data?.ok !== true ||
        typeof data.versionId !== "string" ||
        typeof data.identity_anchor_text !== "string"
      ) {
        setError("We couldn’t save your identity. Please try again.");
        setSaving(false);
        return;
      }

      await onSaveSuccess({
        versionId: data.versionId,
        identity_anchor_text: data.identity_anchor_text,
      });
      setSaving(false);
    } catch {
      setError("Something went wrong.");
      setSaving(false);
    }
  }

  return (
    <div className="space-y-10">
      <section className="space-y-3">
        <h2 className="text-xl font-bold text-gray-900">{copy.nameSectionTitle}</h2>
        <p className="text-sm text-gray-600">{copy.nameSectionHelper}</p>
        <input
          type="text"
          value={preferredName}
          onFocus={noteInteraction}
          onChange={(e) => setPreferredName(e.target.value)}
          disabled={onboardingFormLocked}
          className="w-full border rounded-lg p-4 text-sm"
          placeholder="Your first name or nickname"
          aria-label="What should Coach Pat call you?"
        />
      </section>

      <section className="space-y-8">
        <div className="space-y-2">
          <h2 className="text-2xl font-bold text-gray-900">{copy.identityTitle}</h2>
          <p className="text-gray-700">{copy.identityIntro}</p>
          <p className="text-sm text-gray-600">{copy.identityHelper}</p>
        </div>

        <div>
          <p className="text-sm font-semibold text-gray-900">
            Select all that apply. Pick a few that fit. You can change this later.
          </p>
          <p className="mt-1 text-xs text-gray-500">
            Pick up to {MAX_IDENTITY_INGREDIENTS}. {selectedIngredientCount}/
            {MAX_IDENTITY_INGREDIENTS} selected
          </p>
          {ingredientLimitNotice ? (
            <p className="mt-2 text-xs text-amber-800">
              You can pick up to {MAX_IDENTITY_INGREDIENTS} for now.
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {IDENTITY_INGREDIENTS.map((item) => {
              const on = ingredientIds.includes(item.id);
              const groupMembers = getMutualExclusiveGroupMembers(item.id);
              const groupHasSelection =
                groupMembers != null && groupMembers.some((gid) => ingredientIds.includes(gid));
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => toggleIngredient(item.id)}
                  disabled={onboardingFormLocked}
                  className={[
                    "px-3 py-1.5 rounded-full text-sm border transition text-left",
                    on
                      ? "bg-[var(--brand)] text-white border-[var(--brand)]"
                      : groupHasSelection && groupMembers?.includes(item.id)
                        ? "bg-white text-gray-700 border-gray-300 hover:border-[var(--brand)]"
                        : "bg-white text-gray-700 border-gray-300",
                  ].join(" ")}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>

        {showOtherField ? (
          <div>
            <label className="block text-sm font-semibold text-gray-900 mb-2">
              What would you add?
            </label>
            <input
              type="text"
              value={otherText}
              onChange={(e) => setOtherText(e.target.value)}
              disabled={onboardingFormLocked}
              className="w-full border rounded-lg p-4 text-sm"
              placeholder="Example: artist, musician, volunteer, protector, builder, etc."
            />
          </div>
        ) : null}

        {showImportantPeopleSection ? (
          <div className="space-y-4 rounded-lg border border-gray-200 bg-gray-50 p-4">
            <p className="text-sm font-semibold text-gray-900">Optional — for Coach Pat only</p>
            <p className="text-xs text-gray-600 leading-relaxed">
              Names stay private. They are never shown publicly or to affiliates, and Pat uses them
              sparingly.
            </p>

            {showKidsField ? (
              <div>
                <label className="block text-sm font-medium text-gray-900 mb-2">
                  Kids&apos; first names <span className="font-normal text-gray-500">(optional)</span>
                </label>
                <input
                  type="text"
                  value={peopleFields.kidsNames}
                  onChange={(e) => updatePeopleField("kidsNames", e.target.value)}
                  disabled={onboardingFormLocked}
                  className="w-full border rounded-lg p-3 text-sm bg-white"
                  placeholder="Child name(s)"
                />
                {mode === "onboarding" && peopleFieldNotice?.field === "kidsNames" ? (
                  <div className="mt-2 space-y-2">
                    <p className="text-sm text-red-600">{peopleFieldNotice.error}</p>
                    {peopleFieldNotice.ambiguous ? (
                      <button
                        type="button"
                        onClick={() => restoreOriginalPeopleField("kidsNames")}
                        className="text-sm font-medium text-[var(--brand)] underline underline-offset-2"
                      >
                        Keep original kids&apos; names
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {showSpouseField ? (
              <div>
                <label className="block text-sm font-medium text-gray-900 mb-2">
                  Spouse or partner&apos;s first name{" "}
                  <span className="font-normal text-gray-500">(optional)</span>
                </label>
                <input
                  type="text"
                  value={peopleFields.spouseName}
                  onChange={(e) => updatePeopleField("spouseName", e.target.value)}
                  disabled={onboardingFormLocked}
                  className="w-full border rounded-lg p-3 text-sm bg-white"
                  placeholder="Your spouse or partner's first name"
                />
                {mode === "onboarding" && peopleFieldNotice?.field === "spouseName" ? (
                  <div className="mt-2 space-y-2">
                    <p className="text-sm text-red-600">{peopleFieldNotice.error}</p>
                    {peopleFieldNotice.ambiguous ? (
                      <button
                        type="button"
                        onClick={() => restoreOriginalPeopleField("spouseName")}
                        className="text-sm font-medium text-[var(--brand)] underline underline-offset-2"
                      >
                        Keep original spouse or partner name
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {showGrandkidsField ? (
              <div>
                <label className="block text-sm font-medium text-gray-900 mb-2">
                  Grandkids&apos; first names{" "}
                  <span className="font-normal text-gray-500">(optional)</span>
                </label>
                <input
                  type="text"
                  value={peopleFields.grandkidsNames}
                  onChange={(e) => updatePeopleField("grandkidsNames", e.target.value)}
                  disabled={onboardingFormLocked}
                  className="w-full border rounded-lg p-3 text-sm bg-white"
                  placeholder="Grandchild name(s)"
                />
                {mode === "onboarding" && peopleFieldNotice?.field === "grandkidsNames" ? (
                  <div className="mt-2 space-y-2">
                    <p className="text-sm text-red-600">{peopleFieldNotice.error}</p>
                    {peopleFieldNotice.ambiguous ? (
                      <button
                        type="button"
                        onClick={() => restoreOriginalPeopleField("grandkidsNames")}
                        className="text-sm font-medium text-[var(--brand)] underline underline-offset-2"
                      >
                        Keep original grandkids&apos; names
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {showLeadServeField ? (
              <div>
                <label className="block text-sm font-medium text-gray-900 mb-2">
                  Who do you lead or serve?{" "}
                  <span className="font-normal text-gray-500">(optional)</span>
                </label>
                <input
                  type="text"
                  value={peopleFields.leadServeText}
                  onChange={(e) => updatePeopleField("leadServeText", e.target.value)}
                  disabled={onboardingFormLocked}
                  className="w-full border rounded-lg p-3 text-sm bg-white"
                  placeholder="My team, players, students, staff, etc."
                />
                {mode === "onboarding" && peopleFieldNotice?.field === "leadServeText" ? (
                  <div className="mt-2 space-y-2">
                    <p className="text-sm text-red-600">{peopleFieldNotice.error}</p>
                    {peopleFieldNotice.ambiguous ? (
                      <button
                        type="button"
                        onClick={() => restoreOriginalPeopleField("leadServeText")}
                        className="text-sm font-medium text-[var(--brand)] underline underline-offset-2"
                      >
                        Keep original team value
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {!hasGeneratedOnce && !showResumeIdentity ? (
          <div className="space-y-2">
            {showGenerationFailureEscape ? (
              <p className="text-sm text-gray-700">{GENERATION_FAILURE_ESCAPE_MESSAGE}</p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleGenerate}
                disabled={generating || ingredientIds.length === 0 || onboardingFormLocked}
                className="min-h-11 w-full sm:w-auto bg-[var(--brand)] text-white px-5 py-3 rounded-md text-sm font-semibold disabled:opacity-50"
              >
                {generating ? "Generating…" : "Generate identity statements"}
              </button>
              <button
                type="button"
                onClick={startWriteOwn}
                disabled={onboardingFormLocked}
                className="min-h-11 px-4 py-3 rounded-md border text-sm font-medium"
              >
                Write my own
              </button>
            </div>
            {ingredientIds.length === 0 ? (
              <p className="text-xs text-gray-500">Choose at least one identity ingredient first.</p>
            ) : null}
          </div>
        ) : null}

        {showResumeIdentity ? (
          <div className="space-y-3">
            <p className="text-sm font-semibold text-gray-900">Your identity statement</p>
            <div className="rounded-lg border-2 border-[var(--brand)] bg-white p-4 text-sm text-gray-800">
              {identityAnchor}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleGenerate}
                disabled={generating || ingredientIds.length === 0 || onboardingFormLocked}
                className="px-4 py-2 rounded-md border text-sm font-medium disabled:opacity-50"
              >
                {generating ? "Generating…" : "Generate more"}
              </button>
              <button
                type="button"
                onClick={startEditSavedIdentity}
                disabled={onboardingFormLocked}
                className="px-4 py-2 rounded-md border text-sm font-medium"
              >
                Edit this
              </button>
            </div>
          </div>
        ) : null}

        {showGeneratedOptions ? (
          <div className="space-y-4">
            <p className="text-sm font-semibold text-gray-900">Choose a statement</p>
            <ul className="space-y-3">
              {generatedOptions.map((opt) => {
                const selected = selectedGeneratedOption === opt;
                return (
                  <li key={opt}>
                    <div
                      className={[
                        "rounded-lg border p-4 text-sm text-gray-800",
                        selected ? "border-2 border-[var(--brand)] bg-white" : "border-gray-200",
                      ].join(" ")}
                    >
                      {opt}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-3">
                      <button
                        type="button"
                        onClick={() => useGeneratedOption(opt)}
                        disabled={onboardingFormLocked}
                        className="text-sm font-medium text-[var(--brand)] underline underline-offset-2"
                      >
                        Use this
                      </button>
                      <button
                        type="button"
                        onClick={() => editGeneratedOption(opt)}
                        disabled={onboardingFormLocked}
                        className="text-sm font-medium text-gray-700 underline underline-offset-2"
                        aria-label={`${EDIT_GENERATED_OPTION_LABEL}: ${opt}`}
                      >
                        {EDIT_GENERATED_OPTION_LABEL}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}

        {showEditorTextarea ? (
          <div className="space-y-2">
            <p className="text-sm font-semibold text-gray-900">
              {editorMode === "write-own" ? "Write your identity statement" : "Edit your statement"}
            </p>
            <textarea
              ref={identityEditorRef}
              value={identityAnchor}
              onChange={(e) => {
                if (onboardingFormLocked) return;
                discardInFlightGeneration();
                setIdentityAnchor(e.target.value);
                setIntakeOrigin("user_written");
                setSelectedGeneratedOption(null);
                setWeakAccept(false);
                setShowWeakPanel(false);
              }}
              disabled={onboardingFormLocked}
              rows={3}
              className="w-full border rounded-lg p-4 text-sm"
              placeholder={editorMode === "write-own" ? WRITE_OWN_PLACEHOLDER : undefined}
              aria-label={
                editorMode === "write-own"
                  ? "Write your identity statement"
                  : "Edit your identity statement below"
              }
            />
          </div>
        ) : null}

        {showPostGenerateActions ? (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleGenerate}
              disabled={generating || ingredientIds.length === 0 || onboardingFormLocked}
              className="px-4 py-2 rounded-md border text-sm font-medium disabled:opacity-50"
            >
              {generating ? "Generating…" : "Generate more"}
            </button>
            <button
              type="button"
              onClick={startWriteOwn}
              disabled={onboardingFormLocked}
              className="min-h-11 px-4 py-3 rounded-md border text-sm font-medium"
            >
              Write my own
            </button>
          </div>
        ) : null}

        {showWeakPanel ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950 space-y-4">
            <p>{WEAK_IDENTITY_PROMPT}</p>
            <ul className="space-y-2">
              {WEAK_IDENTITY_SUGGESTIONS.map((suggestion) => (
                <li key={suggestion} className="rounded-md border border-amber-100 bg-white/70 p-3">
                  {suggestion}
                  <button
                    type="button"
                    onClick={() => useSuggestion(suggestion)}
                    className="mt-2 block text-sm font-medium text-[var(--brand)] underline underline-offset-2"
                  >
                    Use suggestion
                  </button>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  setWeakAccept(true);
                  setShowWeakPanel(false);
                }}
                disabled={onboardingFormLocked}
                className="rounded-md border border-amber-300 bg-white px-3 py-2 text-sm font-medium"
              >
                Use mine anyway
              </button>
              <button
                type="button"
                onClick={handleGenerate}
                disabled={generating || ingredientIds.length === 0 || onboardingFormLocked}
                className="rounded-md border border-amber-300 bg-white px-3 py-2 text-sm font-medium disabled:opacity-50"
              >
                Generate more
              </button>
              <button
                type="button"
                onClick={() => {
                  if (identityAnchor) {
                    setEditorMode("edit");
                  } else {
                    startWriteOwn();
                  }
                }}
                disabled={onboardingFormLocked}
                className="rounded-md border border-amber-300 bg-white px-3 py-2 text-sm font-medium"
              >
                Edit
              </button>
            </div>
          </div>
        ) : null}
      </section>

      {mode === "onboarding" &&
      !identitySaved &&
      onboardingIdentityExceedsLimit(identityAnchor) ? (
        <p className="text-sm text-red-600">{ONBOARDING_IDENTITY_LENGTH_ERROR}</p>
      ) : null}

      {error ? <p className="text-sm text-red-600">{error}</p> : null}

      {mode === "onboarding" && identitySaved ? (
        <div className="space-y-3">
          <p className="text-sm font-semibold text-gray-900">{ONBOARDING_IDENTITY_SAVED_MESSAGE}</p>
          <a
            href={ONBOARDING_GOAL_HREF}
            className="inline-flex min-h-11 w-full items-center justify-center bg-[var(--brand)] text-white py-3 rounded-md font-semibold"
          >
            Continue to My Current Goal
          </a>
        </div>
      ) : null}

      {mode === "onboarding" && (conflictCode === "stale" || conflictCode === "unsafe" || ambiguousReloadRequired) ? (
        <div className="space-y-2">
          <p className="text-sm text-gray-700">{ONBOARDING_IDENTITY_RELOAD_DISCARD}</p>
          <button
            type="button"
            onClick={reloadAuthoritativeIdentity}
            className="min-h-11 w-full rounded-md border px-4 py-3 text-sm font-semibold"
          >
            Reload My Identity
          </button>
        </div>
      ) : null}

      {mode === "onboarding" && ambiguousRetryAvailable ? (
        <button
          type="button"
          onClick={() => {
            void retryIdenticalOnboardingSave();
          }}
          className="min-h-11 w-full rounded-md border px-4 py-3 text-sm font-semibold"
        >
          Retry the same save
        </button>
      ) : null}

      {mode === "onboarding" && completedOnboardingBlocked ? (
        <a
          href={ONBOARDING_AUTHORITATIVE_CONTINUE_HREF}
          className="inline-flex min-h-11 w-full items-center justify-center bg-[var(--brand)] text-white py-3 rounded-md font-semibold"
        >
          Continue
        </a>
      ) : null}

      {mode === "onboarding" && conflictCode === "account_deletion_blocked" ? (
        <a
          href={backHref}
          className="inline-flex min-h-11 w-full items-center justify-center rounded-md border px-4 py-3 text-sm font-semibold"
        >
          {ONBOARDING_IDENTITY_ACCOUNT_EXIT}
        </a>
      ) : null}

      <div className="flex gap-4">
        <Link href={backHref} className="text-gray-600 text-sm underline">
          {backLabel}
        </Link>
        <div className="flex-1 space-y-2">
          {mode === "onboarding" &&
          (identitySaved ||
            conflictCode != null ||
            ambiguousRetryAvailable ||
            ambiguousReloadRequired ||
            completedOnboardingBlocked) ? null : (
            <button
              type="button"
              onClick={handleContinue}
              disabled={saving || !canContinue}
              className="min-h-11 w-full bg-[var(--brand)] text-white py-3 rounded-md font-semibold disabled:opacity-50"
            >
              {saving ? "Saving…" : continueLabel}
            </button>
          )}
          {!saving && !identitySaved && continueRequirement ? (
            <p className="text-sm text-gray-600">{continueRequirement}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
