"use client";

import { useEffect, useRef, useState } from "react";
import { GoalObjectiveLine } from "@/components/GoalObjectiveLine";
import { managementGoalWinCountLabel } from "@/components/victory-goal-copy";

export const ROOM_FOR_ANOTHER_MAIN_GOAL = "You have room for another Main Goal. No need to move one out.";

function mainGoalCountWords(count: number): string {
  if (count === 3) return "three";
  return String(count);
}

export type SwitchGoalChoice = {
  id: string;
  behaviorStatement: string;
  overarchingObjective?: string | null;
  objectivePosture?: string | null;
  updatedAt: string;
  goalWinCount?: number | null;
};

const choiceClass =
  "flex min-h-11 w-full cursor-pointer items-start gap-3 rounded-xl border border-white/10 px-3 py-3 text-left focus-within:ring-2 focus-within:ring-[#FF892E]";

export function MainGoalSwitch(props: {
  incoming: {
    behaviorStatement: string;
    overarchingObjective?: string | null;
    objectivePosture?: string | null;
    goalWinCount?: number | null;
  };
  choices: SwitchGoalChoice[];
  busy: boolean;
  onCancel: () => void;
  onConfirm: (outgoingId: string) => void;
}) {
  const [outgoingId, setOutgoingId] = useState("");
  const panelRef = useRef<HTMLElement>(null);
  const selected = props.choices.some((choice) => choice.id === outgoingId);
  const incomingCount = managementGoalWinCountLabel(props.incoming.goalWinCount);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || props.busy) return;
      props.onCancel();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [props.busy, props.onCancel]);

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      aria-labelledby="switch-main-goals-heading"
      className="mt-4 rounded-2xl border border-[#FF892E]/40 bg-[#121a27] p-4 outline-none"
    >
      <h3 id="switch-main-goals-heading" className="text-lg font-bold text-white">
        Switch Main Goals
      </h3>
      <p className="mt-2 text-base text-stone-200">
        You already have {mainGoalCountWords(props.choices.length)} Main Goals. Choose one to move to Other Goals.
      </p>
      <div className="mt-4 rounded-xl border border-white/10 bg-[#0C121D] p-3">
        <p className="text-xs font-semibold uppercase tracking-wide text-[#FF892E]">Incoming goal</p>
        <GoalObjectiveLine
          posture={props.incoming.objectivePosture}
          text={props.incoming.overarchingObjective}
          className="mt-2 break-words text-sm text-stone-300"
        />
        <p className="mt-1 break-words text-base font-bold text-white">{props.incoming.behaviorStatement}</p>
        {incomingCount ? <p className="mt-1 text-sm font-semibold text-[#FF892E]">{incomingCount}</p> : null}
      </div>
      <fieldset className="mt-4 space-y-2">
        <legend className="text-sm font-semibold text-stone-200">Choose the Main Goal to move</legend>
        {props.choices.map((choice) => {
          const count = managementGoalWinCountLabel(choice.goalWinCount);
          return (
            <label key={choice.id} className={choiceClass}>
              <input
                type="radio"
                name="outgoing-main-goal"
                className="mt-1 h-5 w-5 accent-[#FF892E]"
                checked={outgoingId === choice.id}
                onChange={() => setOutgoingId(choice.id)}
              />
              <span className="min-w-0">
                <GoalObjectiveLine
                  posture={choice.objectivePosture}
                  text={choice.overarchingObjective}
                  className="break-words text-sm text-stone-300"
                />
                <span className="mt-1 block break-words text-base font-semibold text-white">
                  {choice.behaviorStatement}
                </span>
                {count ? <span className="mt-1 block text-sm font-semibold text-[#FF892E]">{count}</span> : null}
              </span>
            </label>
          );
        })}
      </fieldset>
      <div className="mt-4 flex flex-wrap gap-3">
        <button
          type="button"
          className="inline-flex min-h-11 items-center justify-center rounded-xl bg-[#FF892E] px-4 text-base font-bold text-[#0C121D] disabled:opacity-50"
          disabled={props.busy || !selected}
          onClick={() => {
            if (selected) props.onConfirm(outgoingId);
          }}
        >
          Switch Main Goals
        </button>
        <button
          type="button"
          className="inline-flex min-h-11 items-center justify-center rounded-xl px-4 text-base font-bold text-[#FF892E]"
          disabled={props.busy}
          onClick={props.onCancel}
        >
          Cancel
        </button>
      </div>
    </section>
  );
}
