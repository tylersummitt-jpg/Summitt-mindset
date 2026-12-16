"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { refreshVictorySurfaces } from "@/app/dashboard/victory-room/refresh-action";
import { GoalObjectiveLine } from "@/components/GoalObjectiveLine";
import { ManageGoalForm, type GoalFormDraft } from "@/components/ManageGoalForm";
import {
  AMBIGUOUS_CHANGE,
  createRequestTracker,
  postGoalOperation,
  readManagedView,
  UNVERIFIED_GOALS,
} from "@/components/manage-goal-request";
import { withVictoryContext, type VictoryNavigationContext } from "@/lib/member-app-home-path";
import type { ManagedGoalCard, PurposeWrite } from "@/lib/manage-goal-purpose";

export default function EditGoalClient(props: {
  goalId: string;
  expectedUpdatedAt: string;
  behaviorStatement: string;
  cadence: "daily" | "non_daily";
  purposeText: string | null;
  category: "main" | "other";
  context: VictoryNavigationContext;
}) {
  const router = useRouter();
  const tracker = useRef(createRequestTracker());
  const inFlight = useRef(false);
  const [draft, setDraft] = useState<GoalFormDraft>({
    purpose: props.purposeText ?? "",
    behavior: props.behaviorStatement,
    cadence: props.cadence,
  });
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState(props.expectedUpdatedAt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<ManagedGoalCard | null>(null);
  const [blocked, setBlocked] = useState(false);
  const reviewRef = useRef<HTMLElement>(null);
  const cancelHref = withVictoryContext("/dashboard/victory-room/goals", props.context);

  useEffect(() => {
    if (blocked) reviewRef.current?.focus();
  }, [blocked]);

  async function save(result: { behavior: string; cadence: "daily" | "non_daily"; purpose: PurposeWrite | null }) {
    if (inFlight.current || blocked) return;
    const payload: Record<string, unknown> = {
      operation: "refine",
      commitmentId: props.goalId,
      expectedUpdatedAt,
      behaviorStatement: result.behavior,
      cadence: result.cadence,
    };
    if (result.purpose) {
      payload.objectivePosture = result.purpose.posture;
      payload.objectiveText = result.purpose.text;
    }
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const requestId = tracker.current.idFor(payload);
      const saved = await postGoalOperation({ ...payload, requestId });
      if (saved.status === "ambiguous") {
        setError(AMBIGUOUS_CHANGE);
        return;
      }
      if (saved.status === "rejected") {
        tracker.current.rotate();
        if (saved.code === "stale") {
          setBlocked(true);
          const fresh = await readManagedView(`view=goal&id=${encodeURIComponent(props.goalId)}`);
          if (fresh.ok && fresh.view === "goal") setReview(fresh.goal);
          else setError(UNVERIFIED_GOALS);
          if (fresh.ok && fresh.view === "goal") {
            setError("This goal changed. Review the current goal before saving again.");
          }
          return;
        }
        setError(saved.error);
        return;
      }
      tracker.current.rotate();
      await refreshVictorySurfaces();
      router.push(cancelHref);
      router.refresh();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <div>
      {blocked ? (
        <section
          ref={reviewRef}
          tabIndex={-1}
          aria-labelledby="review-current-goal"
          className="mb-4 rounded-2xl border border-[#FF892E]/40 bg-[#121a27] p-4 outline-none"
        >
          <h2 id="review-current-goal" className="text-lg font-bold text-white">
            This goal changed
          </h2>
          {review ? (
            <>
              <GoalObjectiveLine posture={review.objectivePosture} text={review.overarchingObjective} className="mt-2 break-words text-sm text-stone-300" />
              <p className="mt-1 break-words text-base font-bold text-white">{review.behaviorStatement}</p>
              <p className="mt-1 text-sm text-stone-300">{review.cadenceKind === "non_daily" ? "Not every day" : "Every day"}</p>
            </>
          ) : (
            <p className="mt-2 text-sm text-stone-200">{error}</p>
          )}
          <button
            type="button"
            className="mt-3 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] disabled:opacity-50"
            disabled={!review}
            onClick={() => {
              if (!review) return;
              setExpectedUpdatedAt(review.updatedAt);
              tracker.current.rotate();
              setBlocked(false);
              setError(null);
            }}
          >
            Review the current goal
          </button>
        </section>
      ) : null}
      <ManageGoalForm
        category={props.category}
        mode="edit"
        originalPurpose={props.purposeText}
        originalBehavior={props.behaviorStatement}
        value={draft}
        onChange={setDraft}
        busy={busy}
        submitDisabled={blocked}
        error={blocked ? null : error}
        submitLabel="Save Changes"
        cancelHref={cancelHref}
        onSubmit={(result) => void save(result)}
      />
    </div>
  );
}
