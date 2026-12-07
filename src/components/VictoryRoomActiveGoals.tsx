"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { refreshVictorySurfaces } from "@/app/dashboard/victory-room/refresh-action";
import { GoalObjectiveLine } from "@/components/VictoryGoalCardActions";
import { goalWinCountLabel } from "@/components/victory-goal-copy";
import { VrIconTrophy } from "@/components/VictoryRoomIcons";

export type VictoryRoomGoalRow = {
  id: string;
  behaviorStatement: string;
  overarchingObjective: string | null;
  objectivePosture: string | null;
  goalWinCount: number | null;
  completedToday: boolean;
  cadenceKind?: string | null;
  completionId: string;
  /** Member-local day this checkbox was rendered for. */
  renderedLocalDay?: string;
};

type VictoryRoomActiveGoalsProps = {
  goals: VictoryRoomGoalRow[];
  showAddGoal: boolean;
  goalsUnavailable: boolean;
  progressKnown: boolean;
  completedCount: number;
};

const circleClass =
  "mt-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]";

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function ProgressRing({ done, total, complete }: { done: number; total: number; complete: boolean }) {
  const size = 104;
  const stroke = 8;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const portion = total > 0 ? Math.min(1, done / total) : 0;
  const dash = circumference * portion;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden className="shrink-0">
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="rgba(255,255,255,0.12)"
        strokeWidth={stroke}
      />
      {portion > 0 ? (
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="#FF892E"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={`${dash} ${circumference - dash}`}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      ) : null}
      {complete ? (
        <path
          d="M36 53.5 47 64.5 69 40.5"
          fill="none"
          stroke="#FF892E"
          strokeWidth="6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : null}
    </svg>
  );
}

export function VictoryRoomActiveGoals({
  goals,
  showAddGoal,
  goalsUnavailable,
  progressKnown,
  completedCount,
}: VictoryRoomActiveGoalsProps) {
  const [rows, setRows] = useState(goals);
  const [doneCount, setDoneCount] = useState(completedCount);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [celebratingId, setCelebratingId] = useState<string | null>(null);
  const completedIds = useRef(new Set(goals.filter((goal) => goal.completedToday).map((goal) => goal.id)));
  const locks = useRef(new Set<string>());

  useEffect(() => {
    setRows(goals);
    setDoneCount(completedCount);
    completedIds.current = new Set(goals.filter((goal) => goal.completedToday).map((goal) => goal.id));
    setCelebratingId((current) =>
      current && goals.some((goal) => goal.id === current && goal.completedToday) ? current : null
    );
  }, [goals, completedCount]);
  const coachedCount = rows.length;
  const dailyTotal = rows.filter((goal) => goal.cadenceKind !== "non_daily").length;
  const won = progressKnown && dailyTotal > 0 && doneCount >= dailyTotal;

  async function markComplete(goal: VictoryRoomGoalRow) {
    if (goal.completedToday || completedIds.current.has(goal.id) || locks.current.has(goal.id)) return;
    locks.current.add(goal.id);
    setPendingId(goal.id);
    setError(null);
    try {
      const res = await fetch("/api/v2/goals/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "goal_win",
          commitmentId: goal.id,
          accomplishmentId: goal.completionId,
          goalDayCompletion: true,
          renderedLocalDay: goal.renderedLocalDay,
        }),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; result?: string } | null;
      if (!res.ok || !body?.ok || (body.result !== "goal_win" && body.result !== "already_complete")) {
        setError("That win could not be saved.");
        return;
      }
      completedIds.current.add(goal.id);
      const fresh = body.result === "goal_win";
      setRows((current) =>
        current.map((item) =>
          item.id === goal.id
            ? {
                ...item,
                completedToday: true,
                goalWinCount: fresh ? (item.goalWinCount ?? 0) + 1 : item.goalWinCount,
              }
            : item
        )
      );
      if (fresh) {
        setDoneCount((count) => count + 1);
        setCelebratingId(goal.id);
        if (!prefersReducedMotion()) {
          try {
            navigator.vibrate?.(12);
          } catch {
            // Haptic feedback is optional and must not block the saved win.
          }
        }
      }
      await refreshVictorySurfaces();
    } catch {
      if (!completedIds.current.has(goal.id)) setError("That win could not be saved.");
    } finally {
      locks.current.delete(goal.id);
      setPendingId((current) => (current === goal.id ? null : current));
    }
  }

  return (
    <div className="space-y-4">
      <section className="rounded-2xl border border-white/10 bg-[#162131] p-4 sm:p-5" aria-labelledby="todays-progress-heading">
        <h2 id="todays-progress-heading" className="text-xl font-bold tracking-tight text-white">
          Today&apos;s Progress
        </h2>
        {goalsUnavailable || !progressKnown ? (
          <p className="mt-3 text-base leading-relaxed text-stone-300">Today&apos;s progress could not be loaded.</p>
        ) : coachedCount === 0 ? (
          <p className="mt-3 text-base leading-relaxed text-stone-300">
            Add a goal to coach, and today can start counting.
          </p>
        ) : dailyTotal === 0 ? (
          <p className="mt-3 text-base leading-relaxed text-stone-300">
            Today&apos;s count follows goals you agreed to do every day.
          </p>
        ) : (
          <div className="mt-4 flex flex-wrap items-center gap-4">
            <ProgressRing done={doneCount} total={dailyTotal} complete={won} />
            <div className="min-w-0">
              <p className="text-4xl font-bold tabular-nums leading-none text-white sm:text-5xl" aria-live="polite">
                {doneCount} of {dailyTotal}
              </p>
              {won ? (
                <p className="mt-2 text-lg font-bold text-[#FF892E]">You won the day!</p>
              ) : null}
            </div>
          </div>
        )}
      </section>

      <section aria-labelledby="my-goals-heading">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 id="my-goals-heading" className="min-w-0 text-xl font-bold tracking-tight text-white">
            My Goals
          </h2>
          {showAddGoal ? (
            <Link
              href="/dashboard/victory-room/goals/new"
              className="inline-flex min-h-11 shrink-0 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
            >
              + Add Goal
            </Link>
          ) : null}
        </div>
        {goalsUnavailable ? (
          <p className="rounded-2xl border border-white/10 bg-[#162131] px-4 py-4 text-base text-stone-300">
            Your goals could not be loaded.
          </p>
        ) : coachedCount === 0 ? (
          <p className="rounded-2xl border border-white/10 bg-[#162131] px-4 py-4 text-base text-stone-300">
            No goals are being coached right now.
          </p>
        ) : (
          <ul className="divide-y divide-white/10 overflow-hidden rounded-2xl border border-white/10 bg-[#162131]">
            {rows.map((goal) => {
              const wins = goalWinCountLabel(goal.goalWinCount ?? 0);
              const daily = goal.cadenceKind !== "non_daily";
              const done = daily && goal.completedToday;
              return (
                <li key={goal.id} className="flex items-start gap-3 px-3 py-3.5 sm:px-4">
                  {progressKnown && daily ? (
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={done}
                      aria-busy={pendingId === goal.id}
                      aria-label={
                        done
                          ? `Completed today: ${goal.behaviorStatement}`
                          : `Mark complete for today: ${goal.behaviorStatement}`
                      }
                      className={`${circleClass} ${
                        done
                          ? "border-[#FF892E] bg-[#FF892E] text-white"
                          : "border-white/35 bg-transparent text-transparent"
                      } ${celebratingId === goal.id ? "vr-complete-pop" : ""}`}
                      onClick={() => void markComplete(goal)}
                    >
                      {done ? (
                        <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden>
                          <path
                            d="M5 12.5 9.5 17 19 7.5"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      ) : (
                        <span className="sr-only">Not completed today</span>
                      )}
                    </button>
                  ) : null}
                  <div className="min-w-0 flex-1">
                    <GoalObjectiveLine
                      posture={goal.objectivePosture}
                      text={goal.overarchingObjective}
                      className="mb-1 break-words text-sm leading-snug text-stone-400"
                    />
                    <p className="break-words text-lg font-bold leading-snug text-white">
                      {goal.behaviorStatement}
                    </p>
                    {wins || done ? (
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                        {wins ? (
                          <p className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#FF892E]">
                            <VrIconTrophy className="h-4 w-4 shrink-0" />
                            {wins}
                          </p>
                        ) : null}
                        {done ? (
                          <p className="text-sm font-semibold text-[#FF892E]">Completed Today</p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {error ? (
          <p role="alert" className="mt-2 text-sm text-stone-300">
            {error}
          </p>
        ) : null}
      </section>

      <Link
        href="/dashboard/victory-room/goals"
        className="flex min-h-12 w-full items-center justify-center rounded-xl border-2 border-[#FF892E] px-4 text-base font-bold text-[#FF892E] hover:bg-[#FF892E]/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
      >
        Manage My Goals
      </Link>
    </div>
  );
}
