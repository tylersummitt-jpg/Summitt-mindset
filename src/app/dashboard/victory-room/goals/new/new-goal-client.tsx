"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { refreshVictorySurfaces } from "@/app/dashboard/victory-room/refresh-action";
import { ManageGoalForm, type GoalFormDraft } from "@/components/ManageGoalForm";
import { MainGoalSwitch, ROOM_FOR_ANOTHER_MAIN_GOAL } from "@/components/MainGoalSwitch";
import {
  AMBIGUOUS_CREATE,
  CREATE_MAYBE_SAVED,
  CREATE_RETRY_NOTE,
  createRequestTracker,
  postGoalOperation,
  readManagedView,
  SAVED_UNVERIFIED,
  UNVERIFIED_GOALS,
  type GoalWriteResult,
} from "@/components/manage-goal-request";
import { withVictoryContext, type VictoryNavigationContext } from "@/lib/member-app-home-path";
import type { ManagedGoalCard, PurposeWrite } from "@/lib/manage-goal-purpose";

type PreparedGoal = {
  behavior: string;
  cadence: "daily" | "non_daily";
  purpose: PurposeWrite | null;
};

type FrozenCreate = {
  body: Record<string, unknown>;
  summary: string;
  outgoingLabel: string | null;
};

type CreatePhase = "form" | "unresolved" | "saved" | "saved_unverified";

export default function NewGoalClient(props: {
  category: "main" | "other";
  context: VictoryNavigationContext;
}) {
  const router = useRouter();
  const tracker = useRef(createRequestTracker());
  const reviewGen = useRef(0);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const frozen = useRef<FrozenCreate | null>(null);
  const closed = useRef(false);
  const [draft, setDraft] = useState<GoalFormDraft>({ purpose: "", behavior: "", cadence: "daily" });
  const [prepared, setPrepared] = useState<PreparedGoal | null>(null);
  const [roster, setRoster] = useState<ManagedGoalCard[] | null>(null);
  const [reviewNonce, setReviewNonce] = useState(0);
  const [phase, setPhase] = useState<CreatePhase>("form");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelHref = withVictoryContext("/dashboard/victory-room/goals", props.context);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (roster && roster.length > 0) return;
    document.getElementById("goal-action")?.focus();
  }, [roster]);

  async function finishSaved() {
    await refreshVictorySurfaces();
    if (!alive.current) return;
    router.push(cancelHref);
    router.refresh();
  }

  function lockSaved() {
    closed.current = true;
    frozen.current = null;
    setPhase("saved");
    setRoster(null);
    setError(null);
  }

  async function readCapacity(): Promise<
    { kind: "full"; goals: ManagedGoalCard[] } | { kind: "room" } | { kind: "unreadable" } | { kind: "ignored" }
  > {
    const gen = reviewGen.current;
    const active = await readManagedView("view=active");
    if (!alive.current || gen !== reviewGen.current) return { kind: "ignored" };
    if (!active.ok || active.view !== "active" || active.cap == null) return { kind: "unreadable" };
    const goals = active.goals.filter((goal) => goal.status === "active");
    if (goals.length >= active.cap && goals.length > 0) return { kind: "full", goals };
    if (goals.length < active.cap) return { kind: "room" };
    return { kind: "unreadable" };
  }

  async function openSwitch(preparedGoal: PreparedGoal) {
    const review = await readCapacity();
    if (!alive.current || review.kind === "ignored") return;
    setPrepared(preparedGoal);
    if (review.kind === "full") {
      setRoster(review.goals);
      setReviewNonce((nonce) => nonce + 1);
      setError("You already have three Main Goals. Choose one to move.");
      return;
    }
    setRoster(null);
    setError(review.kind === "room" ? ROOM_FOR_ANOTHER_MAIN_GOAL : UNVERIFIED_GOALS);
  }

  async function settle(saved: GoalWriteResult, onRejected: () => Promise<void>, keepFrozen = false) {
    if (!alive.current) return;
    if (saved.status === "ambiguous") {
      setPhase("unresolved");
      setRoster(null);
      setError(null);
      return;
    }
    if (saved.status === "rejected") {
      // A later retry can fail before the original receipt is read. That does not
      // prove the unresolved creation never committed, so the frozen request stays.
      if (keepFrozen) {
        setPhase("unresolved");
        setError(saved.error);
        return;
      }
      frozen.current = null;
      tracker.current.rotate();
      setPhase("form");
      await onRejected();
      return;
    }
    lockSaved();
    try {
      await finishSaved();
    } catch {
      if (!alive.current) return;
      setPhase("saved_unverified");
    }
  }

  function createBody(result: PreparedGoal): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      operation: props.category === "main" ? "create_active" : "create_saved",
      behaviorStatement: result.behavior,
      cadence: result.cadence,
    };
    if (result.purpose) {
      payload.objectivePosture = result.purpose.posture;
      payload.objectiveText = result.purpose.text;
    }
    payload.requestId = tracker.current.idFor(payload);
    return payload;
  }

  async function submit(result: PreparedGoal) {
    if (closed.current || frozen.current || phase !== "form" || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      if (props.category === "main") {
        const review = await readCapacity();
        if (!alive.current || review.kind === "ignored") return;
        if (review.kind === "unreadable") {
          setError(UNVERIFIED_GOALS);
          return;
        }
        if (review.kind === "full") {
          setPrepared(result);
          setRoster(review.goals);
          setReviewNonce((nonce) => nonce + 1);
          return;
        }
      }
      const body = createBody(result);
      frozen.current = { body, summary: result.behavior, outgoingLabel: null };
      const saved = await postGoalOperation(body);
      await settle(saved, async () => {
        if (saved.status === "rejected" && saved.code === "needs_outgoing" && props.category === "main") {
          await openSwitch(result);
          return;
        }
        if (saved.status === "rejected") setError(saved.error);
      });
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  async function confirmSwitch(outgoingId: string) {
    if (closed.current || frozen.current || !prepared || !roster || inFlight.current) return;
    const outgoing = roster.find((goal) => goal.id === outgoingId);
    if (!outgoing) return;
    const payload: Record<string, unknown> = {
      operation: "replace_with_new",
      behaviorStatement: prepared.behavior,
      cadence: prepared.cadence,
      outgoingCommitmentId: outgoing.id,
      outgoingExpectedUpdatedAt: outgoing.updatedAt,
      expectedActiveRoster: roster.map((goal) => ({ id: goal.id, updatedAt: goal.updatedAt })),
    };
    if (prepared.purpose) {
      payload.objectivePosture = prepared.purpose.posture;
      payload.objectiveText = prepared.purpose.text;
    }
    payload.requestId = tracker.current.idFor(payload);
    const body = payload;
    frozen.current = { body, summary: prepared.behavior, outgoingLabel: outgoing.behaviorStatement };
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const saved = await postGoalOperation(body);
      await settle(saved, async () => {
        if (saved.status !== "rejected") return;
        if (saved.code === "stale") {
          const review = await readCapacity();
          if (!alive.current || review.kind === "ignored") return;
          if (review.kind === "full") {
            setRoster(review.goals);
            setReviewNonce((nonce) => nonce + 1);
            setError("This goal changed. Review the current Main Goals before switching.");
            return;
          }
          setRoster(null);
          setError(review.kind === "room" ? ROOM_FOR_ANOTHER_MAIN_GOAL : UNVERIFIED_GOALS);
          return;
        }
        setError(saved.error);
      });
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  async function retrySave() {
    const pending = frozen.current;
    if (!pending || closed.current || phase !== "unresolved" || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const saved = await postGoalOperation(pending.body);
      await settle(saved, async () => undefined, true);
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  async function retryNavigation() {
    if (!closed.current || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await finishSaved();
    } catch {
      if (alive.current) setPhase("saved_unverified");
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  const held = frozen.current;
  const incomingPurpose = prepared?.purpose?.posture === "established" ? prepared.purpose.text : null;

  if (phase === "saved" || phase === "saved_unverified") {
    return (
      <section aria-labelledby="saved-goal" className="rounded-2xl border border-[#FF892E]/40 bg-[#121a27] p-4">
        <h2 id="saved-goal" className="text-lg font-bold text-white">
          {phase === "saved_unverified" ? SAVED_UNVERIFIED : "Your goal was saved."}
        </h2>
        {phase === "saved_unverified" ? (
          <div className="mt-4 flex flex-wrap gap-3">
            <button
              type="button"
              className="inline-flex min-h-11 items-center justify-center rounded-xl bg-[#FF892E] px-4 text-base font-bold text-[#0C121D] disabled:opacity-50"
              disabled={busy}
              onClick={() => void retryNavigation()}
            >
              Try again
            </button>
            <Link
              href={cancelHref}
              className="inline-flex min-h-11 items-center justify-center rounded-xl px-4 text-base font-bold text-[#FF892E]"
            >
              Back to Manage My Goals
            </Link>
          </div>
        ) : null}
      </section>
    );
  }

  if (phase === "unresolved") {
    return (
      <section
        role="alert"
        aria-labelledby="unresolved-create"
        className="rounded-2xl border border-[#FF892E]/40 bg-[#121a27] p-4"
      >
        <h2 id="unresolved-create" className="text-lg font-bold text-white">
          {AMBIGUOUS_CREATE}
        </h2>
        <p className="mt-2 text-sm text-stone-200">{CREATE_RETRY_NOTE}</p>
        <p className="mt-2 text-sm text-stone-200">{CREATE_MAYBE_SAVED}</p>
        {error ? <p className="mt-2 text-sm text-stone-200">{error}</p> : null}
        <p className="mt-3 break-words text-base font-bold text-white">{held?.summary}</p>
        {held?.outgoingLabel ? (
          <p className="mt-1 break-words text-sm text-stone-300">Main Goal to move: {held.outgoingLabel}</p>
        ) : null}
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            type="button"
            className="inline-flex min-h-11 items-center justify-center rounded-xl bg-[#FF892E] px-4 text-base font-bold text-[#0C121D] disabled:opacity-50"
            disabled={busy}
            onClick={() => void retrySave()}
          >
            Retry Save
          </button>
          <Link
            href={cancelHref}
            className="inline-flex min-h-11 items-center justify-center rounded-xl px-4 text-base font-bold text-[#FF892E]"
          >
            Back to Manage My Goals
          </Link>
        </div>
      </section>
    );
  }

  return (
    <div>
      {roster && roster.length > 0 ? (
        <MainGoalSwitch
          key={`${reviewNonce}|${roster.map((goal) => `${goal.id}:${goal.updatedAt}`).join("|")}`}
          incoming={{
            behaviorStatement: prepared?.behavior ?? draft.behavior,
            overarchingObjective: incomingPurpose,
            objectivePosture: incomingPurpose ? "established" : null,
            goalWinCount: 0,
          }}
          choices={roster}
          busy={busy}
          onCancel={() => {
            if (busy || frozen.current) return;
            reviewGen.current += 1;
            setRoster(null);
            setError(null);
          }}
          onConfirm={(outgoingId) => void confirmSwitch(outgoingId)}
        />
      ) : (
        <ManageGoalForm
          category={props.category}
          mode="create"
          originalPurpose={null}
          originalBehavior={null}
          value={draft}
          onChange={setDraft}
          busy={busy}
          error={error}
          submitLabel={props.category === "main" ? "Add Main Goal" : "Add Other Goal"}
          cancelHref={cancelHref}
          onSubmit={(result) => void submit(result)}
        />
      )}
      {roster && error ? (
        <p role="alert" className="mt-3 text-sm text-stone-200">
          {error}
        </p>
      ) : null}
    </div>
  );
}
