"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useRef, useState } from "react";
import GoalBuilderClient, {
  type GoalBuilderAppEditDraft,
} from "@/components/GoalBuilderClient";
import { MEMBER_APP_HOME_PATH } from "@/lib/member-app-home-path";
import type { GoalPersonalizationInput } from "@/lib/onboarding-goal-personalization";
import { normalizeIntakeWhitespace } from "@/lib/v2-commitment-intake-validation";

type Step = "choose" | "builder" | "confirm" | "success";

type EditableGoal = {
  id: string;
  title: string;
  behaviorStatement: string;
  updatedAt: string;
  cadence: "daily" | "non_daily";
};

type Props = {
  identityAnchor: string;
  personalizationContext: GoalPersonalizationInput;
  goals: EditableGoal[];
  effectiveCoachingAsk: string | null;
};

function newClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `00000000-0000-4000-8000-${Date.now().toString(16).padStart(12, "0")}`;
}

export default function UpdateGoalClient(props: Props) {
  const router = useRouter();
  const onlyGoal = props.goals.length === 1 ? props.goals[0] : null;
  const [step, setStep] = useState<Step>(onlyGoal ? "builder" : "choose");
  const [selectedId, setSelectedId] = useState(onlyGoal?.id ?? "");
  const [newBar, setNewBar] = useState("");
  const [nextTitle, setNextTitle] = useState("");
  const [nextCadence, setNextCadence] = useState<"daily" | "non_daily">("daily");
  const [builderDraft, setBuilderDraft] = useState<GoalBuilderAppEditDraft | null>(null);
  const requestId = useRef(newClientRequestId());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected = props.goals.find((goal) => goal.id === selectedId) ?? null;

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
    setNextTitle(payload.title);
    setNewBar(payload.behaviorStatement);
    setNextCadence(payload.cadence === "non_daily" ? "non_daily" : "daily");
    requestId.current = newClientRequestId();
    setStep("confirm");
  }

  async function onConfirm() {
    if (busy || !selected) return;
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
          commitmentId: selected.id,
          expectedUpdatedAt: selected.updatedAt,
          title: normalizeIntakeWhitespace(nextTitle),
          behaviorStatement: normalizeIntakeWhitespace(newBar),
          cadence: nextCadence,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        code?: string;
      };
      if (!res.ok || !data.ok) {
        if (data.code === "stale" || data.code === "not_saved") requestId.current = newClientRequestId();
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
        <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">Edit a goal</p>
        <h1 className="mt-2 text-xl font-semibold text-gray-900">Same goal, clearer wording</h1>

        {step === "choose" ? (
          <form
            className="mt-6 space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!selected) {
                setError("Choose which goal to edit.");
                return;
              }
              setError(null);
              setBuilderDraft(null);
              setStep("builder");
            }}
          >
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-gray-900">Choose which goal to edit</legend>
              {props.goals.map((goal) => (
                <label key={goal.id} className="flex items-start gap-2 text-sm text-gray-800">
                  <input
                    type="radio"
                    name="edit-goal"
                    value={goal.id}
                    checked={selectedId === goal.id}
                    onChange={() => setSelectedId(goal.id)}
                  />
                  <span>{goal.behaviorStatement}</span>
                </label>
              ))}
            </fieldset>
            <button type="submit" className="member-attention-cta">
              Continue
            </button>
          </form>
        ) : null}

        {step === "builder" && selected ? (
          <>
            {props.identityAnchor ? (
              <section className="mb-8 mt-6 rounded-lg border bg-gray-50 p-4">
                <h2 className="mb-2 text-lg font-bold text-gray-900">My Identity</h2>
                <p className="text-sm text-gray-700">{props.identityAnchor}</p>
              </section>
            ) : null}
            {props.goals.length > 1 ? (
              <p className="mb-4 text-sm text-gray-700">{selected.behaviorStatement}</p>
            ) : null}
            <GoalBuilderClient
              mode="app_edit"
              identityAnchor={props.identityAnchor}
              personalizationContext={props.personalizationContext}
              generateEndpoint="/api/v2/commitment/generate-goal-options"
              initialLiveBehaviorStatement={selected.behaviorStatement}
              currentTitle={selected.title}
              currentCadence={selected.cadence}
              showCadenceChoice
              effectiveCoachingAsk={onlyGoal ? props.effectiveCoachingAsk : null}
              appEditDraft={builderDraft}
              onAppEditDraftChange={handleBuilderDraftChange}
              backHref={MEMBER_APP_HOME_PATH}
              copy={{
                backLabel: "Cancel",
                continueLabel: "Continue",
              }}
              onGoalReady={onGoalReady}
            />
          </>
        ) : null}

        {step === "confirm" && selected ? (
          <>
            <div className="mt-6 space-y-4 rounded-lg border border-gray-100 bg-gray-50/80 p-4 text-sm">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">Current wording</p>
                <p className="mt-1 text-gray-900">{selected.behaviorStatement}</p>
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">Updated wording</p>
                <p className="mt-1 font-medium text-gray-900">{newBar.trim()}</p>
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
          <p
            className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
            role="alert"
          >
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
