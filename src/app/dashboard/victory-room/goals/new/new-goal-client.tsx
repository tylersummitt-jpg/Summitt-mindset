"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useRef, useState } from "react";
import GoalBuilderClient, { type GoalBuilderAppEditDraft } from "@/components/GoalBuilderClient";
import type { VictoryGoalChoice } from "@/components/VictoryGoalCardActions";
import { MEMBER_APP_HOME_PATH } from "@/lib/member-app-home-path";
import type { GoalPersonalizationInput } from "@/lib/onboarding-goal-personalization";
import { normalizeIntakeWhitespace } from "@/lib/v2-commitment-intake-validation";

type Step = "builder" | "confirm" | "success";

type Props = {
  identityAnchor: string;
  personalizationContext: GoalPersonalizationInput;
  activeGoals: VictoryGoalChoice[];
  atCap: boolean;
};

function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `00000000-0000-4000-8000-${Date.now().toString(16).padStart(12, "0")}`;
}

export default function NewGoalClient(props: Props) {
  const router = useRouter();
  const [step, setStep] = useState<Step>("builder");
  const [statement, setStatement] = useState("");
  const [title, setTitle] = useState("");
  const [cadence, setCadence] = useState<"daily" | "non_daily">("daily");
  const [builderDraft, setBuilderDraft] = useState<GoalBuilderAppEditDraft | null>(null);
  const requestId = useRef(newRequestId());
  const [outgoingId, setOutgoingId] = useState("");
  const [needsOutgoing, setNeedsOutgoing] = useState(props.atCap);
  const [savedWithoutCoaching, setSavedWithoutCoaching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    setCadence(payload.cadence === "non_daily" ? "non_daily" : "daily");
    requestId.current = newRequestId();
    setStep("confirm");
  }

  async function onConfirm(mode: "coach" | "save") {
    if (busy) return;
    const outgoing = props.activeGoals.find((goal) => goal.id === outgoingId) ?? null;
    if (mode === "coach" && needsOutgoing && !outgoing) {
      setError("Choose which goal to pause.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/v2/goals/operate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(
          mode === "save"
            ? {
                operation: "create_saved",
                requestId: requestId.current,
                title: normalizeIntakeWhitespace(title),
                behaviorStatement: normalizeIntakeWhitespace(statement),
                cadence,
              }
            : outgoing
              ? {
                  operation: "replace_with_new",
                  requestId: requestId.current,
                  title: normalizeIntakeWhitespace(title),
                  behaviorStatement: normalizeIntakeWhitespace(statement),
                  cadence,
                  outgoingCommitmentId: outgoing.id,
                  outgoingExpectedUpdatedAt: outgoing.updatedAt,
                }
              : {
                  operation: "create_active",
                  requestId: requestId.current,
                  title: normalizeIntakeWhitespace(title),
                  behaviorStatement: normalizeIntakeWhitespace(statement),
                  cadence,
                }
        ),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; code?: string };
      if (!res.ok || !data.ok) {
        if (data.code === "needs_outgoing") setNeedsOutgoing(true);
        if (data.code === "single_active" || data.code === "stale" || data.code === "not_saved") {
          requestId.current = newRequestId();
        }
        setError(data.error || "That goal could not be saved.");
        return;
      }
      setSavedWithoutCoaching(mode === "save");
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
          <h1 className="text-xl font-semibold text-gray-900">Goal saved</h1>
          <p className="mt-3 text-sm leading-relaxed text-gray-600">
            {savedWithoutCoaching
              ? "This goal is saved. It is not being coached, and your coached goals stay as they are."
              : "This goal is being coached. Your other Goal Wins stay in Victory Room."}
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
        <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">Add a Goal</p>
        <h1 className="mt-2 text-xl font-semibold text-gray-900">A new goal</h1>

        {step === "builder" ? (
          <>
            {props.identityAnchor ? (
              <section className="mb-8 mt-6 rounded-lg border bg-gray-50 p-4">
                <h2 className="mb-2 text-lg font-bold text-gray-900">My Identity</h2>
                <p className="text-sm text-gray-700">{props.identityAnchor}</p>
              </section>
            ) : null}
            <GoalBuilderClient
              mode="app_edit"
              identityAnchor={props.identityAnchor}
              personalizationContext={props.personalizationContext}
              generateEndpoint="/api/v2/commitment/generate-goal-options"
              appEditDraft={builderDraft}
              onAppEditDraftChange={handleBuilderDraftChange}
              backHref={MEMBER_APP_HOME_PATH}
              showCadenceChoice
              copy={{ backLabel: "Cancel", continueLabel: "Continue" }}
              onGoalReady={onGoalReady}
            />
          </>
        ) : null}

        {step === "confirm" ? (
          <>
            <div className="mt-6 rounded-lg border border-gray-100 bg-gray-50/80 p-4 text-sm">
              <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">New goal</p>
              <p className="mt-1 font-medium text-gray-900">{statement.trim()}</p>
              <p className="mt-2 text-gray-700">{cadence === "non_daily" ? "Not every day" : "Every day"}</p>
            </div>
            <p className="mt-4 text-sm leading-relaxed text-gray-600">
              Coaching this goal uses one of your coached-goal places. Saving it does not. A saved goal does not
              pause a goal that is already being coached.
            </p>
            {needsOutgoing ? (
              <fieldset className="mt-4 space-y-2">
                <legend className="text-sm font-medium text-gray-900">
                  To coach this goal, choose which coached goal to pause
                </legend>
                {props.activeGoals.map((goal) => (
                  <label key={goal.id} className="flex items-start gap-2 text-sm text-gray-800">
                    <input
                      type="radio"
                      name="pause-goal"
                      value={goal.id}
                      checked={outgoingId === goal.id}
                      onChange={() => setOutgoingId(goal.id)}
                    />
                    <span>{goal.behaviorStatement}</span>
                  </label>
                ))}
              </fieldset>
            ) : null}
            <div className="mt-8 flex flex-wrap gap-3">
              <button
                type="button"
                className="member-attention-cta disabled:cursor-not-allowed disabled:opacity-50"
                disabled={busy}
                onClick={() => void onConfirm("coach")}
              >
                Coach this goal
              </button>
              <button
                type="button"
                className="rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-50 disabled:opacity-50"
                disabled={busy}
                onClick={() => void onConfirm("save")}
              >
                Save without coaching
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
