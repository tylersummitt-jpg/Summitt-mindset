"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { refreshVictorySurfaces } from "@/app/dashboard/victory-room/refresh-action";
import { VrIconTrophy } from "@/components/VictoryRoomIcons";
import { goalWinCountLabel } from "@/components/victory-goal-copy";
import { vrAccentLink } from "@/components/victory-room-visual";

export type VictoryGoalChoice = {
  id: string;
  behaviorStatement: string;
  updatedAt: string;
};

export type VictoryGoalCardModel = {
  id: string;
  behaviorStatement: string;
  updatedAt: string;
  status: "active" | "paused" | "completed" | "abandoned" | "superseded";
  goalWinCount: number | null;
  overarchingObjective?: string | null;
  objectivePosture?: string | null;
  /** Set for a saved or paused goal. Completed and earlier goals omit it. */
  coachingAction?: "Resume Coaching" | "Start Coaching" | "Coach this again";
  cadenceKind?: string | null;
};

export function GoalObjectiveLine(props: {
  posture?: string | null;
  text?: string | null;
  className?: string;
}) {
  const text = props.text?.trim() ?? "";
  if (!text || (props.posture !== "established" && props.posture !== "achieved")) return null;
  return (
    <p className={props.className ?? "break-words text-sm text-stone-400"}>
      {props.posture === "achieved" ? (
        <span className="font-semibold text-[#FF892E]">Achieved · </span>
      ) : null}
      {text}
    </p>
  );
}

const buttonClass =
  "inline-flex min-h-11 items-center justify-center rounded-xl border border-[#FF892E]/40 bg-[#FF892E]/10 px-3 py-2 text-left text-sm font-semibold text-white hover:bg-[#FF892E]/20 disabled:opacity-50";

const menuButtonClass =
  "block w-full rounded-lg px-3 py-2 text-left text-sm text-stone-200 hover:bg-white/5 disabled:opacity-50";

function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `00000000-0000-4000-8000-${Date.now().toString(16).padStart(12, "0")}`;
}

export function VictoryGoalCardActions({
  goal,
  reporting = false,
  pauseChoices = [],
  atCap = false,
}: {
  goal: VictoryGoalCardModel;
  reporting?: boolean;
  pauseChoices?: VictoryGoalChoice[];
  atCap?: boolean;
}) {
  const reportIds = useRef<Record<string, string>>({});
  const reportOccurredAt = useRef<Record<string, string>>({});
  const manageId = useRef(newRequestId());
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [noteOk, setNoteOk] = useState(false);
  const [chooser, setChooser] = useState(false);
  const [outgoingId, setOutgoingId] = useState("");
  const inFlight = useRef(false);

  function reportOperation(kind: string): { id: string; occurredAt: string } {
    if (!reportIds.current[kind]) {
      reportIds.current[kind] = newRequestId();
      reportOccurredAt.current[kind] = new Date().toISOString();
    }
    return {
      id: reportIds.current[kind],
      occurredAt: reportOccurredAt.current[kind],
    };
  }

  async function report(kind: "goal_win" | "missed" | "partial") {
    if (busy) return;
    setBusy(kind);
    setNote(null);
    try {
      const operation = reportOperation(kind);
      const res = await fetch("/api/v2/goals/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          kind,
          commitmentId: goal.id,
          accomplishmentId: operation.id,
          operationOccurredAt: operation.occurredAt,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: string };
      if (!res.ok || !data.ok) {
        setNoteOk(false);
        setNote(data.error || "That report could not be saved.");
        return;
      }
      delete reportIds.current[kind];
      delete reportOccurredAt.current[kind];
      setNoteOk(true);
      setNote(
        data.result === "goal_win"
          ? "Goal Win saved."
          : data.result === "replayed"
            ? "That report was already saved."
            : "Saved."
      );
      await refreshVictorySurfaces();
    } catch {
      setNoteOk(false);
      setNote("That report could not be saved.");
    } finally {
      setBusy(null);
    }
  }

  async function operate(body: Record<string, string>) {
    if (busy || inFlight.current) return;
    inFlight.current = true;
    setBusy(body.operation);
    setNote(null);
    try {
      const res = await fetch("/api/v2/goals/operate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ ...body, requestId: manageId.current }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; code?: string };
      if (!res.ok || !data.ok) {
        setNoteOk(false);
        setNote(data.error || "That goal could not be saved.");
        if (data.code === "needs_outgoing") setChooser(true);
        if (data.code === "stale" || data.code === "not_saved") manageId.current = newRequestId();
        return;
      }
      manageId.current = newRequestId();
      setNoteOk(true);
      setNote("Saved.");
      setChooser(false);
      await refreshVictorySurfaces();
    } catch {
      setNoteOk(false);
      setNote("That goal could not be saved.");
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  function onDelete() {
    if (busy) return;
    const confirmed = window.confirm(
      "Remove this goal from your lists? Your Goal Wins stay in your lifetime total."
    );
    if (!confirmed) return;
    void operate({
      operation: "soft_delete",
      commitmentId: goal.id,
      expectedUpdatedAt: goal.updatedAt,
    });
  }

  function onReactivate() {
    if (busy || inFlight.current) return;
    if (atCap) {
      setChooser(true);
      setNote(null);
      return;
    }
    void operate({
      operation: "reactivate",
      commitmentId: goal.id,
      expectedUpdatedAt: goal.updatedAt,
    });
  }

  function confirmReplacement() {
    if (busy || inFlight.current || !outgoingId) return;
    const outgoing = pauseChoices.find((choice) => choice.id === outgoingId);
    if (!outgoing) return;
    void operate({
      operation: "replace_with_existing",
      outgoingCommitmentId: outgoing.id,
      outgoingExpectedUpdatedAt: outgoing.updatedAt,
      incomingCommitmentId: goal.id,
      incomingExpectedUpdatedAt: goal.updatedAt,
    });
  }

  function cancelReplacement() {
    if (busy || inFlight.current) return;
    setOutgoingId("");
    setChooser(false);
    setNote(null);
  }

  const canEdit = goal.status === "active" || goal.status === "paused";
  const canReactivate = goal.status !== "active";

  return (
    <div className="mt-3">
      {goalWinCountLabel(goal.goalWinCount ?? 0) ? (
        <p className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#FF892E]">
          <VrIconTrophy className="h-4 w-4 shrink-0" />
          {goalWinCountLabel(goal.goalWinCount ?? 0)}
        </p>
      ) : null}

      {reporting && goal.status === "active" ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void report("goal_win")}>
            I did this
          </button>
          <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void report("missed")}>
            {goal.cadenceKind === "non_daily" ? "I missed an agreed action" : "I did not do this"}
          </button>
          {goal.cadenceKind === "non_daily" ? null : (
            <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void report("partial")}>
              I partly did this
            </button>
          )}
        </div>
      ) : null}

      <details className="mt-3">
        <summary className={`${vrAccentLink} cursor-pointer`}>Manage</summary>
        <div className="mt-2 rounded-xl border border-white/10 bg-[#070b12] p-1">
          {canEdit ? (
            <Link href={`/dashboard/victory-room/goals/${goal.id}/edit`} className={menuButtonClass}>
              Edit
            </Link>
          ) : null}
          {goal.status === "active" ? (
            <>
              <button
                type="button"
                className={menuButtonClass}
                disabled={busy !== null}
                onClick={() =>
                  void operate({
                    operation: "pause",
                    commitmentId: goal.id,
                    expectedUpdatedAt: goal.updatedAt,
                  })
                }
              >
                Pause
              </button>
              <button
                type="button"
                className={menuButtonClass}
                disabled={busy !== null}
                onClick={() =>
                  void operate({
                    operation: "complete",
                    commitmentId: goal.id,
                    expectedUpdatedAt: goal.updatedAt,
                  })
                }
              >
                Complete
              </button>
            </>
          ) : null}
          {canReactivate && !chooser ? (
            <button type="button" className={menuButtonClass} disabled={busy !== null} onClick={onReactivate}>
              {goal.coachingAction ?? "Coach this again"}
            </button>
          ) : null}
          <Link href={`/dashboard/victory-room/goals/${goal.id}`} className={menuButtonClass}>
            View Goal Wins
          </Link>
          <button type="button" className={menuButtonClass} disabled={busy !== null} onClick={onDelete}>
            Delete
          </button>
        </div>
      </details>

      {chooser ? (
        <fieldset className="mt-3 space-y-3">
          <legend className="text-sm font-semibold text-white">Confirm replacement</legend>
          <p className="text-sm text-stone-200">
            <span className="font-semibold text-white">Incoming goal: </span>
            {goal.behaviorStatement}
          </p>
          {pauseChoices.length > 0 ? (
            <div className="space-y-2">
              <p className="text-sm text-stone-300">Choose the coached goal to pause.</p>
              {pauseChoices.map((choice) => (
                <label key={choice.id} className="flex items-start gap-2 text-sm text-stone-200">
                  <input
                    type="radio"
                    name={`pause-${goal.id}`}
                    value={choice.id}
                    checked={outgoingId === choice.id}
                    onChange={() => setOutgoingId(choice.id)}
                  />
                  <span>{choice.behaviorStatement}</span>
                </label>
              ))}
            </div>
          ) : (
            <p className="text-sm text-stone-300">A coached goal to pause could not be loaded.</p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={buttonClass}
              disabled={busy !== null || outgoingId === ""}
              onClick={confirmReplacement}
            >
              Confirm Replacement
            </button>
            <button type="button" className={buttonClass} disabled={busy !== null} onClick={cancelReplacement}>
              Cancel
            </button>
          </div>
        </fieldset>
      ) : null}

      {note ? (
        <p className={`mt-3 text-sm ${noteOk ? "text-emerald-200" : "text-amber-100"}`} role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}
