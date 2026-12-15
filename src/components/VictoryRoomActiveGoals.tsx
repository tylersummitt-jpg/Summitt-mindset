"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { refreshVictorySurfaces } from "@/app/dashboard/victory-room/refresh-action";
import { GoalObjectiveLine } from "@/components/VictoryGoalCardActions";
import { goalWinCountLabel } from "@/components/victory-goal-copy";
import { VrIconArrow, VrIconCalendar, VrIconChevron, VrIconTrophy } from "@/components/VictoryRoomIcons";
import {
  vrCalendarCellFuture,
  vrCalendarCellInteractive,
  vrCalendarCellSelected,
  vrCalendarCellToday,
  vrCalendarNavBtn,
  vrCalendarWeekday,
} from "@/components/victory-room-visual";
import {
  VICTORY_CALENDAR_WEEKDAY_LABELS,
  buildGoalsDayHref,
  buildVictoryCalendarGrid,
  formatVictoryCalendarMonthLabel,
  nextVictoryCalendarMonth,
  previousVictoryCalendarMonth,
} from "@/lib/v2-victory-calendar";

export type VictoryRoomGoalWinChoice = {
  id: string;
  updatedAt: string;
  title: string;
};

export type VictoryRoomGoalRow = {
  id: string;
  behaviorStatement: string;
  overarchingObjective: string | null;
  objectivePosture: string | null;
  displayTitle?: string;
  goalWinCount: number | null;
  completedToday: boolean;
  cadenceKind?: string | null;
  completionEligible?: boolean;
  goalUpdatedAt?: string;
  completionId?: string;
  renderedLocalDay?: string;
  fingerprint?: string;
  activeWins?: VictoryRoomGoalWinChoice[];
  restore?: { id: string; updatedAt: string } | null;
};

type VictoryRoomActiveGoalsProps = {
  goals: VictoryRoomGoalRow[];
  showAddGoal: boolean;
  goalsUnavailable: boolean;
  progressKnown: boolean;
  completedCount: number;
  progressHeading?: string;
  goalsDayLabel?: string;
  selectedDayKey?: string;
  todayKey?: string;
  returnToTodayHref?: string;
  calendarMonth?: string | null;
  calendarDay?: string | null;
};

type DayCompletionBody = {
  ok?: boolean;
  error?: string;
  checked?: boolean;
  fingerprint?: string;
  behaviorStatement?: string;
  displayTitle?: string;
  overarchingObjective?: string | null;
  objectivePosture?: string | null;
  cadenceKind?: string;
  goalUpdatedAt?: string;
  completionEligible?: boolean;
  activeGoalWinCount?: number;
  active?: { id: string; updatedAt: string; title: string }[];
  restore?: { id: string; updatedAt: string } | null;
};

type HeldCompletion = {
  dayKey: string;
  submittedFingerprint: string;
  fingerprint: string;
  row: VictoryRoomGoalRow;
  settled: boolean;
};

const RECONCILE_LIMIT_MS = 4000;

function goalSignature(rows: VictoryRoomGoalRow[]): string {
  return rows
    .map((goal) => `${goal.id}:${goal.fingerprint ?? ""}:${goal.completedToday}:${goal.behaviorStatement}`)
    .join("|");
}

function dailyCircle(goal: VictoryRoomGoalRow): boolean {
  return goal.completionEligible !== false && goal.cadenceKind !== "non_daily";
}

const circleClass =
  "mt-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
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

function GoalsDayControl({
  label,
  selectedDayKey,
  todayKey,
  returnToTodayHref,
  calendarMonth,
  calendarDay,
}: {
  label: string;
  selectedDayKey?: string;
  todayKey?: string;
  returnToTodayHref?: string;
  calendarMonth?: string | null;
  calendarDay?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [monthKey, setMonthKey] = useState(
    selectedDayKey?.slice(0, 7) || todayKey?.slice(0, 7) || ""
  );
  const viewingToday = !selectedDayKey || !todayKey || selectedDayKey === todayKey;
  const slots = monthKey ? buildVictoryCalendarGrid(monthKey) : null;
  const monthLabel = formatVictoryCalendarMonthLabel(monthKey);
  const currentMonth = todayKey?.slice(0, 7) ?? "";
  const prevMonth = previousVictoryCalendarMonth(monthKey);
  const nextMonth = nextVictoryCalendarMonth(monthKey);
  const atCurrentMonth = !currentMonth || monthKey >= currentMonth;

  function dayHref(dayKey: string): string {
    return buildGoalsDayHref({
      monthKey: calendarMonth,
      victoryDay: calendarDay,
      goalsDay: dayKey,
      todayKey: todayKey ?? dayKey,
    });
  }

  return (
    <div className="mb-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button
          type="button"
          className="inline-flex min-h-12 w-fit max-w-full min-w-0 items-center gap-2 rounded-xl border border-[#FF892E] px-3.5 py-2 text-left text-base font-semibold text-white hover:bg-[#FF892E]/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
          aria-expanded={open}
          aria-label={open ? `Close the calendar. ${label}` : `Choose a day. ${label}`}
          onClick={() => setOpen((current) => !current)}
        >
          <VrIconCalendar className="h-5 w-5 shrink-0 text-[#FF892E]" />
          <span className="min-w-0">{label}</span>
          <VrIconChevron className="h-5 w-5 shrink-0 text-[#FF892E]" />
        </button>
        {!viewingToday && returnToTodayHref ? (
          <Link
            href={returnToTodayHref}
            className="inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
          >
            Return to Today
          </Link>
        ) : null}
      </div>
      {open && slots && monthLabel && todayKey ? (
        <div className="mt-2 rounded-2xl border border-white/10 bg-[#121a27] p-3">
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              className={vrCalendarNavBtn}
              aria-label="Previous month"
              disabled={!prevMonth}
              onClick={() => {
                if (prevMonth) setMonthKey(prevMonth);
              }}
            >
              <VrIconArrow className="h-5 w-5 rotate-180" />
            </button>
            <p className="min-w-0 flex-1 text-center text-sm font-semibold tracking-wide text-stone-100">
              {monthLabel}
            </p>
            <button
              type="button"
              className={vrCalendarNavBtn}
              aria-label="Next month"
              disabled={atCurrentMonth || !nextMonth}
              onClick={() => {
                if (!atCurrentMonth && nextMonth) setMonthKey(nextMonth);
              }}
            >
              <VrIconArrow className="h-5 w-5" />
            </button>
          </div>
          <div className="mt-3 grid grid-cols-7 gap-1 text-center">
            {VICTORY_CALENDAR_WEEKDAY_LABELS.map((weekday, index) => (
              <div key={`${weekday}-${index}`} className={vrCalendarWeekday}>
                {weekday}
              </div>
            ))}
            {slots.map((slot, index) => {
              if (slot.kind === "blank") {
                return <div key={`blank-${index}`} className="h-11" />;
              }
              const future = slot.dateKey > todayKey;
              const selected = slot.dateKey === selectedDayKey;
              const today = slot.dateKey === todayKey;
              if (future) {
                return (
                  <div key={slot.dateKey} className={vrCalendarCellFuture}>
                    {slot.dayOfMonth}
                  </div>
                );
              }
              return (
                <Link
                  key={slot.dateKey}
                  href={dayHref(slot.dateKey)}
                  aria-current={selected ? "date" : undefined}
                  className={`${vrCalendarCellInteractive} ${selected ? vrCalendarCellSelected : ""} ${today ? vrCalendarCellToday : ""}`}
                >
                  {slot.dayOfMonth}
                </Link>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function VictoryRoomActiveGoals({
  goals,
  showAddGoal,
  goalsUnavailable,
  progressKnown,
  completedCount,
  progressHeading = "Today's Progress",
  goalsDayLabel = "Today",
  selectedDayKey,
  todayKey,
  returnToTodayHref,
  calendarMonth,
  calendarDay,
}: VictoryRoomActiveGoalsProps) {
  const [rows, setRows] = useState(goals);
  const [doneCount, setDoneCount] = useState(completedCount);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [choosingId, setChoosingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [celebratingId, setCelebratingId] = useState<string | null>(null);
  const [holding, setHolding] = useState(false);
  const listBusy = useRef(false);
  const confirmations = useRef(new Map<string, HeldCompletion>());
  const recoveryBaseline = useRef<string | null>(null);
  const selectedRef = useRef(selectedDayKey);
  selectedRef.current = selectedDayKey;
  const viewingToday = !selectedDayKey || !todayKey || selectedDayKey === todayKey;

  function releaseInteraction() {
    listBusy.current = false;
    setPendingId(null);
    setHolding(false);
  }

  useEffect(() => {
    const pending = confirmations.current;
    const recovering = recoveryBaseline.current;
    if (recovering) {
      if (goalSignature(goals) === recovering) return;
      recoveryBaseline.current = null;
      pending.clear();
      setRows(goals);
      setDoneCount(completedCount);
      setError(null);
      releaseInteraction();
      return;
    }
    if (pending.size === 0) {
      setRows(goals);
      setDoneCount(completedCount);
      setCelebratingId((current) =>
        current && goals.some((goal) => goal.id === current && goal.completedToday) ? current : null
      );
      return;
    }

    for (const [id, held] of pending) {
      const incoming = goals.find((goal) => goal.id === id);
      if (!incoming || incoming.renderedLocalDay !== held.dayKey) pending.delete(id);
    }

    let sawStale = false;
    const merged = goals.map((incoming) => {
      const held = pending.get(incoming.id);
      if (!held) return incoming;
      const staleEcho =
        held.submittedFingerprint !== held.fingerprint && incoming.fingerprint === held.submittedFingerprint;
      if (staleEcho) {
        sawStale = true;
        return held.row;
      }
      held.row = incoming;
      held.fingerprint = incoming.fingerprint || held.fingerprint;
      held.settled = true;
      return incoming;
    });
    setRows(merged);
    setCelebratingId((current) =>
      current && merged.some((goal) => goal.id === current && goal.completedToday) ? current : null
    );
    const waiting = [...pending.values()].some((held) => !held.settled);
    if (waiting) return;
    if (!sawStale) setDoneCount(completedCount);
    releaseInteraction();
  }, [goals, completedCount]);

  useEffect(() => {
    if (!holding) return;
    const timer = window.setTimeout(() => {
      for (const held of confirmations.current.values()) held.settled = true;
      listBusy.current = false;
      setPendingId(null);
      setHolding(false);
      setError((current) => current ?? "Victory Room is still catching up. Your saved change is shown.");
    }, RECONCILE_LIMIT_MS);
    return () => window.clearTimeout(timer);
  }, [holding]);

  const coachedCount = rows.length;
  const dailyTotal = rows.filter((goal) => dailyCircle(goal)).length;
  const won = progressKnown && dailyTotal > 0 && doneCount >= dailyTotal;

  async function submitCircle(
    goal: VictoryRoomGoalRow,
    desired: "checked" | "unchecked",
    win: { id: string; updatedAt: string } | null
  ) {
    if (listBusy.current) return;
    const startedDay = selectedRef.current;
    listBusy.current = true;
    setPendingId(goal.id);
    setChoosingId(null);
    setError(null);
    const actionId = desired === "checked" && !win ? crypto.randomUUID() : null;
    let keepLocked = false;
    try {
      const res = await fetch("/api/v2/goals/day-completion", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commitmentId: goal.id,
          dayKey: goal.renderedLocalDay,
          mode: viewingToday ? "today" : "selected",
          desired,
          fingerprint: goal.fingerprint,
          winId: win?.id,
          expectedUpdatedAt: win?.updatedAt,
          actionId,
        }),
      });
      const body = (await res.json().catch(() => null)) as DayCompletionBody | null;
      if (selectedRef.current !== startedDay) {
        confirmations.current.clear();
        recoveryBaseline.current = null;
        try {
          await refreshVictorySurfaces();
        } catch {
          setError("That could not be saved. Refresh Victory Room and try again.");
        }
        return;
      }
      if (!res.ok || !body?.ok || !body.fingerprint) {
        setError(body?.error || "That could not be saved. Refresh Victory Room and try again.");
        recoveryBaseline.current = goalSignature(rows);
        setHolding(true);
        keepLocked = true;
        try {
          await refreshVictorySurfaces();
        } catch {
          recoveryBaseline.current = null;
          keepLocked = false;
        }
        return;
      }
      const confirmedFingerprint = body.fingerprint;
      const statement =
        typeof body.behaviorStatement === "string" && body.behaviorStatement
          ? body.behaviorStatement
          : goal.behaviorStatement;
      const confirmed: VictoryRoomGoalRow = {
        ...goal,
        behaviorStatement: statement,
        overarchingObjective:
          body.overarchingObjective === null || typeof body.overarchingObjective === "string"
            ? (body.overarchingObjective ?? goal.overarchingObjective)
            : goal.overarchingObjective,
        objectivePosture:
          body.objectivePosture === null || typeof body.objectivePosture === "string"
            ? (body.objectivePosture ?? goal.objectivePosture)
            : goal.objectivePosture,
        displayTitle: typeof body.displayTitle === "string" ? body.displayTitle : goal.displayTitle,
        cadenceKind: typeof body.cadenceKind === "string" ? body.cadenceKind : goal.cadenceKind,
        completionEligible:
          typeof body.completionEligible === "boolean" ? body.completionEligible : goal.completionEligible,
        goalUpdatedAt: typeof body.goalUpdatedAt === "string" ? body.goalUpdatedAt : goal.goalUpdatedAt,
        completedToday: body.checked === true,
        goalWinCount: typeof body.activeGoalWinCount === "number" ? body.activeGoalWinCount : goal.goalWinCount,
        fingerprint: confirmedFingerprint,
        activeWins: Array.isArray(body.active)
          ? body.active.map((choice) => ({
              id: choice.id,
              updatedAt: choice.updatedAt,
              title: choice.title || statement,
            }))
          : goal.activeWins,
        restore: body.restore ?? null,
      };
      if (confirmed.renderedLocalDay && confirmed.fingerprint) {
        confirmations.current.set(goal.id, {
          dayKey: confirmed.renderedLocalDay,
          submittedFingerprint: goal.fingerprint ?? "",
          fingerprint: confirmed.fingerprint,
          row: confirmed,
          settled: false,
        });
      }
      setRows((current) => current.map((item) => (item.id === goal.id ? confirmed : item)));
      setDoneCount((count) => {
        const wasDone = goal.completedToday;
        const nowDone = body.checked === true;
        if (wasDone === nowDone) return count;
        return nowDone ? count + 1 : Math.max(0, count - 1);
      });
      if (body.checked === true && desired === "checked") {
        setCelebratingId(goal.id);
        if (!prefersReducedMotion()) {
          try {
            navigator.vibrate?.(12);
          } catch {
            // Haptic feedback is optional and must not block the saved win.
          }
        }
      }
      setHolding(true);
      keepLocked = true;
      try {
        await refreshVictorySurfaces();
      } catch {
        const held = confirmations.current.get(goal.id);
        if (held) held.settled = true;
        setError("Saved. Victory Room could not refresh. Your change is still shown.");
        keepLocked = false;
      }
    } catch {
      if (selectedRef.current === startedDay) {
        setError("That could not be saved. Refresh Victory Room and try again.");
      }
      try {
        await refreshVictorySurfaces();
      } catch {
        // A failed refresh must release the list. The member can try again.
      }
    } finally {
      if (!keepLocked || (confirmations.current.size === 0 && !recoveryBaseline.current)) {
        releaseInteraction();
      }
    }
  }

  function onCircle(goal: VictoryRoomGoalRow) {
    if (listBusy.current || pendingId || holding || !goal.fingerprint || !goal.renderedLocalDay) return;
    if (goal.completedToday) {
      const active = goal.activeWins ?? [];
      if (active.length > 1) {
        setChoosingId(goal.id);
        setError(null);
        return;
      }
      const only = active[0];
      if (!only) {
        setError("That day changed. Refresh Victory Room and try again.");
        void refreshVictorySurfaces();
        return;
      }
      void submitCircle(goal, "unchecked", only);
      return;
    }
    void submitCircle(goal, "checked", goal.restore ?? null);
  }

  return (
    <div className="space-y-4">
      <section className="rounded-2xl border border-white/10 bg-[#162131] p-4 sm:p-5" aria-labelledby="todays-progress-heading">
        <h2 id="todays-progress-heading" className="text-xl font-bold tracking-tight text-white">
          {progressHeading}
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
        <GoalsDayControl
          label={goalsDayLabel}
          selectedDayKey={selectedDayKey}
          todayKey={todayKey}
          returnToTodayHref={returnToTodayHref}
          calendarMonth={calendarMonth}
          calendarDay={calendarDay}
        />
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
              const daily = dailyCircle(goal);
              const done = daily && goal.completedToday;
              const dayLabel = viewingToday ? "today" : goalsDayLabel;
              return (
                <li key={goal.id} className="px-3 py-3.5 sm:px-4">
                  <div className="flex items-start gap-3">
                    {progressKnown && daily ? (
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={done}
                        aria-busy={pendingId === goal.id}
                        disabled={pendingId !== null || holding}
                        aria-label={
                          done
                            ? `Completed ${dayLabel}: ${goal.behaviorStatement}`
                            : `Mark complete for ${dayLabel}: ${goal.behaviorStatement}`
                        }
                        className={`${circleClass} ${
                          done
                            ? "border-[#FF892E] bg-[#FF892E] text-white"
                            : "border-white/35 bg-transparent text-transparent"
                        } ${celebratingId === goal.id ? "vr-complete-pop" : ""}`}
                        onClick={() => onCircle(goal)}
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
                          <span className="sr-only">Not completed {dayLabel}</span>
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
                            <p className="text-sm font-semibold text-[#FF892E]">
                              {viewingToday ? "Completed Today" : "Completed"}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  {choosingId === goal.id && (goal.activeWins?.length ?? 0) > 1 ? (
                    <div className="mt-3 space-y-2 pl-14">
                      <p className="text-sm text-stone-300">Which win should be removed?</p>
                      {goal.activeWins?.map((win) => (
                        <button
                          key={win.id}
                          type="button"
                          className="flex min-h-11 w-full items-center rounded-xl border border-white/15 px-3 text-left text-sm font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E]"
                          onClick={() => void submitCircle(goal, "unchecked", win)}
                        >
                          {win.title}
                        </button>
                      ))}
                      <button
                        type="button"
                        className="inline-flex min-h-11 items-center text-sm font-semibold text-stone-300"
                        onClick={() => setChoosingId(null)}
                      >
                        Keep them
                      </button>
                    </div>
                  ) : null}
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
