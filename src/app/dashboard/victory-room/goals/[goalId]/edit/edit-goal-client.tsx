"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useRef, useState } from "react";
import GoalBuilderClient, { type GoalBuilderAppEditDraft } from "@/components/GoalBuilderClient";
import { MEMBER_APP_HOME_PATH } from "@/lib/member-app-home-path";
import type { GoalPersonalizationInput } from "@/lib/onboarding-goal-personalization";
import { normalizeIntakeWhitespace } from "@/lib/v2-commitment-intake-validation";

type Step = "builder" | "confirm" | "success";

type Props = {
  goalId: string;
  expectedUpdatedAt: string;
  currentBehaviorStatement: string;
  currentTitle: string;
  currentCadence: "daily" | "non_daily";
  identityAnchor: string;
  personalizationContext: GoalPersonalizationInput;
  effectiveCoachingAsk: string | null;
  objectiveText: string | null;
  objectivePosture: string | null;
};

function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `00000000-0000-4000-8000-${Date.now().toString(16).padStart(12, "0")}`;
}

export default function EditGoalClient(props: Props) {
  const router = useRouter();
  const [step, setStep] = useState<Step>("builder");
  const [statement, setStatement] = useState("");
  const [title, setTitle] = useState(props.currentTitle);
  const [cadence, setCadence] = useState<"daily" | "non_daily">(props.currentCadence);
  const [builderDraft, setBuilderDraft] = useState<GoalBuilderAppEditDraft | null>(null);
  const requestId = useRef(newRequestId());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [objective, setObjective] = useState(props.objectiveText ?? "");
  const [objectiveVersion, setObjectiveVersion] = useState(props.expectedUpdatedAt);
  const [objectiveNote, setObjectiveNote] = useState<string | null>(null);

  const saveObjective = useCallback(async (posture: "established" | "none") => {
    setBusy(true);
    setError(null);
    setObjectiveNote(null);
    try {
      const res = await fetch("/api/v2/goals/objective", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goalId: props.goalId,
          requestId: newRequestId(),
          expectedUpdatedAt: objectiveVersion,
          posture,
          objectiveText: posture === "established" ? objective : "",
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        updatedAt?: string;
      };
      if (!res.ok || !data.ok) {
        setError(data.error || "That objective could not be saved.");
        return;
      }
      if (data.updatedAt) setObjectiveVersion(data.updatedAt);
      if (posture === "none") setObjective("");
      setObjectiveNote(posture === "none" ? "Objective removed." : "Objective saved.");
      router.refresh();
    } catch {
      setError("That objective could not be saved.");
    } finally {
      setBusy(false);
    }
  }, [objective, objectiveVersion, props.goalId, router]);

  const pageShellClass = "mx-auto max-w-2xl min-w-0 px-6 py-8 pb-10 md:py-10";
  const cardClass =
    "goal-form-card rounded-2xl border border-[var(--border)] bg-white p-6 text-gray-900 shadow-md shadow-gray-900/[0.05] ring-1 ring-black/[0.04] sm:p-8";

  const handleBuilderDraftChange = useCallback((draft: GoalBuilderAppEditDraft) => {
    setBuilderDraft(draft);
  }, []);

  function onGoalReady(payload: {
    title: string;
    behaviorStatement: string;
    cadence?: "daily" | "non_daily";
  }) {
    setError(null);
    setTitle(payload.title);
    setStatement(payload.behaviorStatement);
    if (payload.cadence) setCadence(payload.cadence);
    requestId.current = newRequestId();
    setStep("confirm");
  }

  async function onConfirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/v2/goals/operate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          operation: "refine",
          requestId: requestId.current,
          commitmentId: props.goalId,
          expectedUpdatedAt: props.expectedUpdatedAt,
          title: normalizeIntakeWhitespace(title),
          behaviorStatement: normalizeIntakeWhitespace(statement),
          cadence,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; code?: string };
      if (!res.ok || !data.ok) {
        if (data.code === "stale" || data.code === "not_saved") requestId.current = newRequestId();
        setError(data.error || "That goal could not be saved.");
        return;
      }
      setStep("success");
      router.refresh();
    } catch {
      setError("That goal could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  if (step === "success") {
    return (
      <div className={pageShellClass}>
        <div className={cardClass}>
          <h1 className="text-xl font-semibold text-gray-900">Goal updated</h1>
          <p className="mt-3 text-sm leading-relaxed text-gray-600">
            This is the same goal. Its Goal Wins stay with it.
          </p>
          <div className="mt-8">
            <Link href={MEMBER_APP_HOME_PATH} className="member-attention-cta text-center">
              Back to Victory Room
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={pageShellClass}>
      <div className={cardClass}>
        <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">Edit goal</p>
        <h1 className="mt-2 text-xl font-semibold text-gray-900">Same goal, clearer wording</h1>
        <div className="mt-6 rounded-lg border border-gray-100 bg-gray-50/80 p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
            {props.objectivePosture === "achieved" ? "Achieved objective" : "Larger objective"}
          </p>
          <input
            value={objective}
            onChange={(event) => setObjective(event.target.value)}
            className="mt-2 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900"
            maxLength={500}
          />
          <div className="mt-3 flex flex-wrap gap-3">
            <button
              type="button"
              className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-900 disabled:opacity-50"
              disabled={busy || objective.trim().length < 2}
              onClick={() => void saveObjective("established")}
            >
              Save objective
            </button>
            <button
              type="button"
              className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-900 disabled:opacity-50"
              disabled={busy || (!props.objectiveText && !objective.trim())}
              onClick={() => void saveObjective("none")}
            >
              Remove objective
            </button>
          </div>
          {objectiveNote ? <p className="mt-2 text-sm text-gray-600">{objectiveNote}</p> : null}
        </div>
        {step === "builder" ? (
          <GoalBuilderClient
            mode="app_edit"
            identityAnchor={props.identityAnchor}
            personalizationContext={props.personalizationContext}
            generateEndpoint="/api/v2/commitment/generate-goal-options"
            initialLiveBehaviorStatement={props.currentBehaviorStatement}
            currentTitle={props.currentTitle}
            currentCadence={props.currentCadence}
            showCadenceChoice
            effectiveCoachingAsk={props.effectiveCoachingAsk}
            appEditDraft={builderDraft}
            onAppEditDraftChange={handleBuilderDraftChange}
            backHref={`/dashboard/victory-room/goals/${props.goalId}`}
            copy={{ backLabel: "Cancel", continueLabel: "Continue" }}
            onGoalReady={onGoalReady}
          />
        ) : null}
        {step === "confirm" ? (
          <>
            <div className="mt-6 space-y-4 rounded-lg border border-gray-100 bg-gray-50/80 p-4 text-sm">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">Current wording</p>
                <p className="mt-1 text-gray-900">{props.currentBehaviorStatement}</p>
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">Updated wording</p>
                <p className="mt-1 font-medium text-gray-900">{statement.trim()}</p>
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">How often</p>
                <p className="mt-1 text-gray-900">{cadence === "non_daily" ? "Not every day" : "Every day"}</p>
              </div>
            </div>
            <p className="mt-4 text-sm leading-relaxed text-gray-600">
              Saving keeps this goal and the Goal Wins already attached to it.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <button
                type="button"
                className="member-attention-cta disabled:cursor-not-allowed disabled:opacity-50"
                disabled={busy}
                onClick={() => void onConfirm()}
              >
                Save wording
              </button>
              <button
                type="button"
                className="rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-50 disabled:opacity-50"
                disabled={busy}
                onClick={() => setStep("builder")}
              >
                Back
              </button>
            </div>
          </>
        ) : null}
        {error ? (
          <p className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
