"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { MainGoalSwitch, ROOM_FOR_ANOTHER_MAIN_GOAL, type SwitchGoalChoice } from "@/components/MainGoalSwitch";
import { GoalObjectiveLine } from "@/components/GoalObjectiveLine";
import { VrIconTrophy } from "@/components/VictoryRoomIcons";
import { managementGoalWinCountLabel } from "@/components/victory-goal-copy";
import { withVictoryContext, type VictoryNavigationContext } from "@/lib/member-app-home-path";
import {
  AMBIGUOUS_CHANGE,
  createRequestTracker,
  postGoalOperation,
  UNVERIFIED_GOALS,
} from "@/components/manage-goal-request";

export { GoalObjectiveLine };

export type VictoryGoalCardModel = {
  id: string;
  behaviorStatement: string;
  overarchingObjective?: string | null;
  objectivePosture?: string | null;
  updatedAt: string;
  status: string;
  cadenceKind?: string | null;
  goalWinCount?: number | null;
};

const menuButtonClass =
  "flex min-h-11 w-full items-center rounded-lg px-3 text-left text-sm font-semibold text-stone-200 hover:bg-white/5 disabled:opacity-50";

export type MainRosterReview =
  | { kind: "full"; choices: SwitchGoalChoice[] }
  | { kind: "room" }
  | { kind: "closed"; message: string }
  | { kind: "unreadable" };

export function VictoryGoalCardActions(props: {
  goal: VictoryGoalCardModel;
  category: "main" | "other";
  atCap: boolean;
  mainChoices: SwitchGoalChoice[];
  context?: VictoryNavigationContext;
  onRoster: () => Promise<MainRosterReview | null>;
  onSettled: (result: "saved" | "unknown") => void;
}) {
  const { goal } = props;
  const tracker = useRef(createRequestTracker());
  const inFlight = useRef(false);
  const alive = useRef(true);
  const makeMainRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const wasSwitching = useRef(false);
  const reviewGen = useRef(0);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [choices, setChoices] = useState(props.mainChoices);
  const [reviewNonce, setReviewNonce] = useState(0);
  const countLabel = managementGoalWinCountLabel(goal.goalWinCount);
  const context = props.context ?? {};

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (wasSwitching.current && !switching) makeMainRef.current?.focus();
    wasSwitching.current = switching;
  }, [switching]);

  useEffect(() => {
    if (!confirmDelete) return;
    dialogRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || busy) return;
      setConfirmDelete(false);
      deleteRef.current?.focus();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [confirmDelete, busy]);

  async function send(payload: Record<string, unknown>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNote(null);
    const requestId = tracker.current.idFor(payload);
    try {
      const result = await postGoalOperation({ ...payload, requestId });
      if (result.status === "ambiguous") {
        setNote(AMBIGUOUS_CHANGE);
        props.onSettled("unknown");
        return;
      }
      if (result.status === "rejected") {
        tracker.current.rotate();
        if (result.code === "needs_outgoing" || (result.code === "stale" && switching)) {
          await showReviewedRoster(result.code === "stale");
          return;
        }
        setNote(result.error);
        if (result.code === "stale") props.onSettled("unknown");
        return;
      }
      tracker.current.rotate();
      setSwitching(false);
      setConfirmDelete(false);
      props.onSettled("saved");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function showReviewedRoster(afterStale: boolean) {
    const gen = ++reviewGen.current;
    const review = await props.onRoster();
    if (!alive.current || gen !== reviewGen.current) return;
    if (!review || review.kind === "unreadable" || (review.kind === "full" && review.choices.length === 0)) {
      setChoices([]);
      setSwitching(false);
      setNote(UNVERIFIED_GOALS);
      return;
    }
    if (review.kind === "room") {
      setChoices([]);
      setSwitching(false);
      setNote(ROOM_FOR_ANOTHER_MAIN_GOAL);
      return;
    }
    if (review.kind === "closed") {
      setChoices([]);
      setSwitching(false);
      setNote(review.message);
      return;
    }
    setChoices(review.choices);
    setReviewNonce((nonce) => nonce + 1);
    setConfirmDelete(false);
    setSwitching(true);
    setNote(afterStale ? "This goal changed. Review the current Main Goals before switching." : null);
  }

  async function openSwitch() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNote(null);
    try {
      await showReviewedRoster(false);
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  const editHref = withVictoryContext(`/dashboard/victory-room/goals/${goal.id}/edit`, context);
  const winsHref = withVictoryContext(`/dashboard/victory-room/goals/${goal.id}`, context);

  return (
    <div className="mt-3">
      {countLabel ? (
        <p className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#FF892E]">
          <VrIconTrophy className="h-4 w-4 shrink-0" />
          {countLabel}
        </p>
      ) : null}
      {note ? (
        <p role="alert" className="mt-2 text-sm text-stone-200">
          {note}
        </p>
      ) : null}
      {confirmDelete ? (
        <div
          ref={dialogRef}
          role="dialog"
          tabIndex={-1}
          aria-labelledby={`delete-${goal.id}`}
          className="mt-3 rounded-xl border border-white/10 bg-[#121a27] p-4 outline-none"
        >
          <h3 id={`delete-${goal.id}`} className="text-base font-bold text-white">
            Delete this goal?
          </h3>
          <p className="mt-2 text-sm text-stone-200">
            This will remove the goal from your goal lists. Your previously earned Goal Wins will remain in your lifetime total.
          </p>
          <div className="mt-3 flex flex-wrap gap-3">
            <button
              type="button"
              className="inline-flex min-h-11 items-center rounded-xl bg-[#FF892E] px-4 text-sm font-bold text-[#0C121D] disabled:opacity-50"
              disabled={busy}
              onClick={() =>
                void send({
                  operation: "soft_delete",
                  commitmentId: goal.id,
                  expectedUpdatedAt: goal.updatedAt,
                })
              }
            >
              Delete Goal
            </button>
            <button
              type="button"
              className="inline-flex min-h-11 items-center text-sm font-bold text-[#FF892E]"
              disabled={busy}
              onClick={() => {
                setConfirmDelete(false);
                deleteRef.current?.focus();
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      <details className="mt-3">
        <summary className="inline-flex min-h-11 cursor-pointer items-center text-base font-bold text-[#FF892E]">
          Manage
        </summary>
        <div className="mt-2 rounded-xl border border-white/10 bg-[#070b12] p-1">
          <Link href={editHref} className={menuButtonClass}>
            Edit Goal
          </Link>
          {props.category === "main" ? (
            <button
              type="button"
              className={menuButtonClass}
              disabled={busy}
              onClick={() =>
                void send({
                  operation: "pause",
                  commitmentId: goal.id,
                  expectedUpdatedAt: goal.updatedAt,
                })
              }
            >
              Move to Other Goals
            </button>
          ) : (
            <button
              ref={makeMainRef}
              type="button"
              className={menuButtonClass}
              disabled={busy}
              onClick={() => {
                if (props.atCap) return openSwitch();
                return send({
                  operation: "reactivate",
                  commitmentId: goal.id,
                  expectedUpdatedAt: goal.updatedAt,
                });
              }}
            >
              Make a Main Goal
            </button>
          )}
          <Link href={winsHref} className={menuButtonClass}>
            View Goal Wins
          </Link>
          <button ref={deleteRef} type="button" className={menuButtonClass} disabled={busy} onClick={() => setConfirmDelete(true)}>
            Delete Goal
          </button>
        </div>
      </details>
      {switching && choices.length > 0 ? (
        <MainGoalSwitch
          key={`${reviewNonce}|${goal.updatedAt}|${choices.map((choice) => `${choice.id}:${choice.updatedAt}`).join("|")}`}
          incoming={{
            behaviorStatement: goal.behaviorStatement,
            overarchingObjective: goal.overarchingObjective,
            objectivePosture: goal.objectivePosture,
            goalWinCount: goal.goalWinCount,
          }}
          choices={choices}
          busy={busy}
          onCancel={() => {
            if (busy) return;
            reviewGen.current += 1;
            setSwitching(false);
          }}
          onConfirm={(outgoingId) => {
            const outgoing = choices.find((choice) => choice.id === outgoingId);
            if (!outgoing) return;
            void send({
              operation: "replace_with_existing",
              outgoingCommitmentId: outgoing.id,
              outgoingExpectedUpdatedAt: outgoing.updatedAt,
              incomingCommitmentId: goal.id,
              incomingExpectedUpdatedAt: goal.updatedAt,
              expectedActiveRoster: choices.map((choice) => ({ id: choice.id, updatedAt: choice.updatedAt })),
            });
          }}
        />
      ) : null}
    </div>
  );
}
