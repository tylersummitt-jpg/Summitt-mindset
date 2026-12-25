"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { refreshVictorySurfaces } from "@/app/dashboard/victory-room/refresh-action";
import {
  beginGoalDayCircle,
  circleEligible,
  goalSignature,
  GoalDayCircleButton,
  GoalDayRemovalChooser,
  requestOtherGoalsPage,
  submitGoalDayCompletion,
  VICTORY_ROOM_CHECK_COPY,
  type GoalDayRuntime,
  type HeldCompletion,
  type OtherGoalsCursor,
  type VictoryRoomGoalRow,
  type VictoryRoomGoalWinChoice,
} from "@/components/GoalDayCompletion";
import {
  GoalDayReflection,
  type GoalDayReflectionAbsenceView,
  type GoalDayReflectionView,
} from "@/components/GoalDayReflection";
import { GoalObjectiveLine } from "@/components/VictoryGoalCardActions";
import { VictoryCalendarGrid } from "@/components/VictoryCalendarGrid";
import {
  GoalCategoryInfoButton,
  MAIN_GOALS_INFO_BODY,
  MAIN_GOALS_INFO_QUOTE,
  OTHER_GOALS_INFO_BODY,
  OTHER_GOALS_INFO_QUOTE,
} from "@/components/VictoryRoomInfoButton";
import { VrIconCalendar, VrIconChevron, VrIconTrophy } from "@/components/VictoryRoomIcons";
import {
  VictoryRoomWidgetInstallGuide,
  type WidgetInstallGuideAudience,
} from "@/components/VictoryRoomWidgetInstallGuide";
import { withVictoryContext } from "@/lib/member-app-home-path";

export type { VictoryRoomGoalRow, VictoryRoomGoalWinChoice };

type VictoryRoomActiveGoalsProps = {
  goals: VictoryRoomGoalRow[];
  showAddGoal: boolean;
  goalsUnavailable: boolean;
  progressKnown: boolean;
  goalsDayLabel?: string;
  selectedDayKey?: string;
  todayKey?: string;
  returnToTodayHref?: string;
  calendarMonth?: string | null;
  calendarMarkers?: Record<string, { count: number; hasGoalWin: boolean; hasProudMoment: boolean }>;
  reflections?: GoalDayReflectionView[];
  previousReflections?: GoalDayReflectionView[];
  reflectionAbsences?: GoalDayReflectionAbsenceView[];
  reflectionsUnavailable?: boolean;
  expandReflectionGoalId?: string | null;
  widgetInstallAudience?: WidgetInstallGuideAudience | null;
};

export type { GoalDayReflectionView };

function victoryRoomWinCount(count: number | null | undefined): string | null {
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
  return count === 1 ? "1 Goal Win" : `${count} Goal Wins`;
}

const RECONCILE_LIMIT_MS = 4000;
const GOAL_VERSION_STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function authoritativeGoalVersion(value: string | undefined): string | null {
  return typeof value === "string" && GOAL_VERSION_STAMP_RE.test(value) ? value : null;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function dedupeGoals(rows: VictoryRoomGoalRow[]): VictoryRoomGoalRow[] {
  const seen = new Set<string>();
  const kept: VictoryRoomGoalRow[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    kept.push(row);
  }
  return kept;
}

export function GoalsDayControl({
  label,
  selectedDayKey,
  todayKey,
  returnToTodayHref,
  calendarMonth,
  calendarMarkers,
  calendarPath,
}: {
  label: string;
  selectedDayKey?: string;
  todayKey?: string;
  returnToTodayHref?: string;
  calendarMonth?: string | null;
  calendarMarkers?: Record<string, { count: number; hasGoalWin: boolean; hasProudMoment: boolean }>;
  calendarPath?: string;
}) {
  const [open, setOpen] = useState(false);
  const viewingToday = !selectedDayKey || !todayKey || selectedDayKey === todayKey;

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
      {open && calendarMonth && todayKey ? (
        <div className="mt-2 rounded-2xl border border-white/10 bg-[#121a27] p-3">
          <VictoryCalendarGrid
            compact
            monthKey={calendarMonth}
            currentMonthKey={todayKey.slice(0, 7)}
            todayKey={todayKey}
            selectedDay={selectedDayKey ?? null}
            markers={calendarMarkers ?? {}}
            calendarPath={calendarPath}
            onDaySelect={() => setOpen(false)}
          />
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
  goalsDayLabel = "Today",
  selectedDayKey,
  todayKey,
  returnToTodayHref,
  calendarMonth,
  calendarMarkers,
  reflections = [],
  previousReflections = [],
  reflectionAbsences = [],
  reflectionsUnavailable = false,
  expandReflectionGoalId = null,
  widgetInstallAudience = null,
}: VictoryRoomActiveGoalsProps) {
  const [rows, setRows] = useState(goals);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [choosingId, setChoosingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [celebratingId, setCelebratingId] = useState<string | null>(null);
  const [holding, setHolding] = useState(false);
  const [unverifiedIds, setUnverifiedIds] = useState<Set<string>>(() => new Set());
  const listBusy = useRef(false);
  const confirmations = useRef(new Map<string, HeldCompletion>());
  const recoveryBaseline = useRef<string | null>(null);
  const opSeq = useRef(0);
  const selectedRef = useRef(selectedDayKey);
  selectedRef.current = selectedDayKey;
  const dayEpoch = useRef(0);
  const epochDay = useRef(selectedDayKey);
  if (epochDay.current !== selectedDayKey) {
    epochDay.current = selectedDayKey;
    dayEpoch.current += 1;
  }
  const [scopedDay, setScopedDay] = useState(selectedDayKey);
  if (scopedDay !== selectedDayKey) {
    setScopedDay(selectedDayKey);
    setChoosingId(null);
    setError(null);
    setUnverifiedIds(new Set());
  }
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
      setError(null);
      releaseInteraction();
      return;
    }
    if (pending.size === 0) {
      setRows(goals);
      setCelebratingId((current) =>
        current && goals.some((goal) => goal.id === current && goal.completedToday) ? current : null
      );
      return;
    }

    for (const goal of goals) {
      const held = pending.get(goal.id);
      if (held?.scope === "other") pending.delete(goal.id);
    }
    for (const [id, held] of pending) {
      if (held.scope === "other") continue;
      const incoming = goals.find((goal) => goal.id === id);
      if (!incoming || incoming.renderedLocalDay !== held.dayKey) pending.delete(id);
    }

    let sawStale = false;
    const settledIds: string[] = [];
    const merged = goals.map((incoming) => {
      const held = pending.get(incoming.id);
      if (!held || held.scope !== "main") return incoming;
      const staleEcho =
        held.submittedFingerprint !== held.fingerprint && incoming.fingerprint === held.submittedFingerprint;
      if (staleEcho) {
        sawStale = true;
        return held.row;
      }
      held.row = incoming;
      held.fingerprint = incoming.fingerprint || held.fingerprint;
      held.settled = true;
      settledIds.push(incoming.id);
      return incoming;
    });
    if (settledIds.length > 0) {
      setUnverifiedIds((current) => {
        let changed = false;
        const next = new Set(current);
        for (const id of settledIds) {
          if (next.delete(id)) changed = true;
        }
        return changed ? next : current;
      });
    }
    setRows(merged);
    setCelebratingId((current) =>
      current && merged.some((goal) => goal.id === current && goal.completedToday) ? current : null
    );
    const waiting = [...pending.values()].some((held) => !held.settled);
    if (waiting) return;
    releaseInteraction();
  }, [goals]);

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
  const [otherOpen, setOtherOpen] = useState(false);
  const [otherRows, setOtherRows] = useState<VictoryRoomGoalRow[]>([]);
  const [otherCursor, setOtherCursor] = useState<OtherGoalsCursor | null>(null);
  const [otherHasMore, setOtherHasMore] = useState(false);
  const [otherLoading, setOtherLoading] = useState(false);
  const [otherError, setOtherError] = useState<string | null>(null);
  const [otherReadyDay, setOtherReadyDay] = useState<string | null>(null);
  const otherGen = useRef(0);
  const otherDepth = useRef(0);
  const otherLoadingRef = useRef(false);
  const otherCursorRef = useRef<OtherGoalsCursor | null>(null);
  otherCursorRef.current = otherCursor;
  const otherOpenRef = useRef(otherOpen);
  otherOpenRef.current = otherOpen;
  const otherRowsRef = useRef(otherRows);
  otherRowsRef.current = otherRows;
  const otherRetryRef = useRef<"reload" | "more">("reload");
  const mainIdsRef = useRef(new Set<string>());
  mainIdsRef.current = new Set(goals.map((goal) => goal.id));
  const seenMainKey = useRef(goals.map((goal) => goal.id).join("\n"));
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function trackableOther(row: VictoryRoomGoalRow, day: string): boolean {
    if (mainIdsRef.current.has(row.id)) return false;
    if (row.renderedLocalDay && row.renderedLocalDay !== day) return false;
    if (row.status && row.status !== "paused") return false;
    return true;
  }

  function overlayFresh(
    row: VictoryRoomGoalRow,
    day: string,
    loadSeq: number,
    loadEpoch: number
  ): VictoryRoomGoalRow {
    const held = confirmations.current.get(row.id);
    if (!held || held.scope !== "other" || held.dayKey !== day) return row;
    if (held.epoch !== loadEpoch || held.seq <= loadSeq) {
      confirmations.current.delete(row.id);
      return row;
    }
    return held.row;
  }

  function rememberNewerHolds(
    rows: VictoryRoomGoalRow[],
    day: string,
    loadSeq: number,
    loadEpoch: number
  ): VictoryRoomGoalRow[] {
    const merged = [...rows];
    for (const [id, held] of confirmations.current) {
      if (held.scope !== "other" || held.dayKey !== day || held.epoch !== loadEpoch || held.seq <= loadSeq) continue;
      if (!trackableOther(held.row, day) || merged.some((row) => row.id === id)) continue;
      merged.unshift(held.row);
    }
    return merged;
  }

  async function reloadOtherGoals(day: string, reason: "load" | "verify" = "load"): Promise<boolean> {
    const gen = ++otherGen.current;
    const loadSeq = opSeq.current;
    const loadEpoch = dayEpoch.current;
    otherLoadingRef.current = true;
    otherRetryRef.current = "reload";
    setOtherLoading(true);
    setOtherError(null);
    setOtherReadyDay(null);
    const depth = Math.max(1, otherDepth.current);
    let cursor: OtherGoalsCursor | null = null;
    let collected: VictoryRoomGoalRow[] = [];
    let hasMore = false;
    let next: OtherGoalsCursor | null = null;
    let pages = 0;
    const fail = (message: string) => {
      otherLoadingRef.current = false;
      setOtherLoading(false);
      setOtherError(message);
      if (reason === "verify") {
        setOtherReadyDay(day);
        setUnverifiedIds((current) => {
          const nextIds = new Set(current);
          for (const row of otherRowsRef.current) nextIds.add(row.id);
          return nextIds;
        });
      }
      return false;
    };
    for (let pageNumber = 0; pageNumber < depth; pageNumber += 1) {
      let page: Awaited<ReturnType<typeof requestOtherGoalsPage>>;
      try {
        page = await requestOtherGoalsPage(day, cursor);
      } catch {
        if (gen !== otherGen.current || !alive.current) return false;
        return fail(reason === "verify" ? "Current progress could not be verified." : "Your other goals could not be loaded.");
      }
      if (gen !== otherGen.current || selectedRef.current !== day || !alive.current) return false;
      if (!page.ok) {
        return fail(reason === "verify" ? "Current progress could not be verified." : page.error);
      }
      const accepted = page.goals
        .filter((goal) => trackableOther(goal, day))
        .map((goal) => overlayFresh(goal, day, loadSeq, loadEpoch));
      collected = rememberNewerHolds(dedupeGoals([...collected, ...accepted]), day, loadSeq, loadEpoch);
      hasMore = page.hasMore;
      next = page.nextCursor;
      pages += 1;
      if (!hasMore || !next) break;
      cursor = next;
    }
    if (gen !== otherGen.current || selectedRef.current !== day || !alive.current) return false;
    otherDepth.current = pages;
    setOtherRows(collected);
    setOtherCursor(next);
    setOtherHasMore(hasMore && next != null);
    setOtherReadyDay(day);
    setUnverifiedIds((current) => {
      let changed = false;
      const nextIds = new Set(current);
      for (const row of otherRowsRef.current) {
        if (nextIds.delete(row.id)) changed = true;
      }
      for (const row of collected) {
        if (nextIds.delete(row.id)) changed = true;
      }
      return changed ? nextIds : current;
    });
    otherLoadingRef.current = false;
    setOtherLoading(false);
    return true;
  }

  useEffect(() => {
    const day = selectedDayKey ?? "";
    if (!otherOpen || !day) {
      setOtherReadyDay(null);
      return;
    }
    void reloadOtherGoals(day);
  }, [selectedDayKey, otherOpen]);

  useEffect(() => {
    const mainKey = goals.map((goal) => goal.id).join("\n");
    if (seenMainKey.current === mainKey) return;
    seenMainKey.current = mainKey;
    const ids = new Set(goals.map((goal) => goal.id));
    setOtherRows((current) => current.filter((row) => !ids.has(row.id) && (!row.status || row.status === "paused")));
    if (otherOpenRef.current && selectedRef.current) void reloadOtherGoals(selectedRef.current);
  }, [goals]);

  async function showMoreOtherGoals() {
    const day = selectedRef.current ?? "";
    const cursor = otherCursorRef.current;
    if (!day || !cursor || otherLoadingRef.current || !otherHasMore || listBusy.current) return;
    const gen = ++otherGen.current;
    const loadSeq = opSeq.current;
    const loadEpoch = dayEpoch.current;
    otherLoadingRef.current = true;
    otherRetryRef.current = "more";
    setOtherLoading(true);
    setOtherError(null);
    let page: Awaited<ReturnType<typeof requestOtherGoalsPage>>;
    try {
      page = await requestOtherGoalsPage(day, cursor);
    } catch {
      if (gen !== otherGen.current || !alive.current) return;
      otherLoadingRef.current = false;
      setOtherLoading(false);
      setOtherError("Your other goals could not be loaded.");
      return;
    }
    if (gen !== otherGen.current || selectedRef.current !== day || dayEpoch.current !== loadEpoch || !alive.current) return;
    if (!page.ok) {
      otherLoadingRef.current = false;
      setOtherLoading(false);
      setOtherError(page.error);
      return;
    }
    const accepted = page.goals
      .filter((goal) => trackableOther(goal, day))
      .map((goal) => overlayFresh(goal, day, loadSeq, loadEpoch));
    setOtherRows((current) => dedupeGoals([...current, ...accepted]));
    setOtherCursor(page.nextCursor);
    setOtherHasMore(page.hasMore && page.nextCursor != null);
    otherDepth.current += 1;
    setOtherReadyDay(day);
    otherLoadingRef.current = false;
    setOtherLoading(false);
  }

  async function verifySavedProgress() {
    try {
      await refreshVictorySurfaces();
    } catch {
      setError("Current progress could not be verified.");
      return;
    }
    if (otherOpenRef.current && selectedRef.current) {
      const loaded = await reloadOtherGoals(selectedRef.current, "verify");
      if (!loaded) setError("Current progress could not be verified.");
    }
  }

  function retryOtherRead() {
    const day = selectedRef.current ?? "";
    if (!day || day !== selectedDayKey) return;
    if (otherRetryRef.current === "more" && otherCursorRef.current) {
      void showMoreOtherGoals();
      return;
    }
    void reloadOtherGoals(day);
  }

  async function reconcileOther(day: string, ambiguous: boolean) {
    const currentDay = selectedRef.current ?? "";
    if (!otherOpenRef.current || !currentDay) {
      setOtherReadyDay(null);
      return;
    }
    const moved = currentDay !== day;
    await reloadOtherGoals(currentDay, ambiguous || moved ? "verify" : "load");
    if (moved || !ambiguous || selectedRef.current !== day || !otherOpenRef.current) return;
    setError(null);
  }

  async function settleObsoleteVisit(forOtherWrite: boolean) {
    if (forOtherWrite && selectedRef.current && otherOpenRef.current) {
      await reloadOtherGoals(selectedRef.current, "verify");
    } else if (forOtherWrite) {
      setOtherReadyDay(null);
    }
    try {
      await refreshVictorySurfaces();
    } catch {
      // revalidatePath does not establish that the current Other Goals list arrived.
    }
  }

  function completionRuntime(): GoalDayRuntime {
    return {
      todayKey,
      selectedRef,
      dayEpoch,
      listBusy,
      confirmations,
      opSeq,
      recoveryBaseline,
      pendingId,
      holding,
      unverifiedIds,
      setPendingId,
      setChoosingId,
      setHolding,
      setError,
      setUnverifiedIds,
      isOther: (id) => otherRowsRef.current.some((row) => row.id === id),
      applyConfirmed: (confirmed) => {
        setRows((current) => current.map((item) => (item.id === confirmed.id ? confirmed : item)));
        setOtherRows((current) => current.map((item) => (item.id === confirmed.id ? confirmed : item)));
      },
      mainSignature: () => goalSignature(rows),
      refresh: () => refreshVictorySurfaces(),
      reconcileOther,
      settleObsolete: settleObsoleteVisit,
      release: releaseInteraction,
      onCelebrated: (goalId) => {
        setCelebratingId(goalId);
        if (!prefersReducedMotion()) {
          try {
            navigator.vibrate?.(12);
          } catch {
            // Haptic feedback is optional and must not block the saved win.
          }
        }
      },
      copy: VICTORY_ROOM_CHECK_COPY,
    };
  }

  function submitCircle(
    goal: VictoryRoomGoalRow,
    desired: "checked" | "unchecked",
    win: { id: string; updatedAt: string } | null,
  ) {
    void submitGoalDayCompletion(completionRuntime(), goal, desired, win);
  }

  function onCircle(goal: VictoryRoomGoalRow) {
    beginGoalDayCircle(completionRuntime(), goal, submitCircle);
  }

  const otherListReady = otherOpen && otherReadyDay === selectedDayKey;
  const visibleOtherRows = otherRows.filter((row) => !selectedDayKey || trackableOther(row, selectedDayKey));

  function goalItem(goal: VictoryRoomGoalRow, circlesEnabled: boolean, allowReflection = false) {
    const wins = victoryRoomWinCount(goal.goalWinCount);
    const dayCurrent = !selectedDayKey || !goal.renderedLocalDay || goal.renderedLocalDay === selectedDayKey;
    const showCircle = circlesEnabled && dayCurrent && circleEligible(goal);
    const locked = unverifiedIds.has(goal.id);
    const done = showCircle && goal.completedToday;
    const dayLabel = viewingToday ? "today" : goalsDayLabel;
    const note =
      allowReflection && selectedDayKey
        ? reflections.find((item) => item.commitmentId === goal.id && item.localDate === selectedDayKey) ?? null
        : null;
    return (
      <li key={goal.id} className="px-3 py-3.5 sm:px-4">
        <div className="flex items-start gap-3">
          {showCircle ? (
            <GoalDayCircleButton
              goal={goal}
              done={done}
              dayLabel={dayLabel}
              pending={pendingId === goal.id}
              disabled={pendingId !== null || holding || locked}
              celebrating={celebratingId === goal.id}
              onCircle={() => onCircle(goal)}
            />
          ) : null}
          <div className="min-w-0 flex-1">
            <GoalObjectiveLine
              posture={goal.objectivePosture}
              text={goal.overarchingObjective}
              className="mb-1 break-words text-sm leading-snug text-stone-400"
            />
            <p className="break-words text-lg font-bold leading-snug text-white">{goal.behaviorStatement}</p>
            {done ? (
              <p className="mt-1.5 text-sm font-semibold text-[#FF892E]">
                {viewingToday ? "Completed Today" : "Completed"}
              </p>
            ) : null}
          </div>
          {wins ? (
            <p className="mt-0.5 inline-flex shrink-0 items-center gap-1.5 text-sm font-semibold text-[#FF892E]">
              <VrIconTrophy className="h-4 w-4 shrink-0" />
              {wins}
            </p>
          ) : null}
        </div>
        {allowReflection && dayCurrent && selectedDayKey ? (
          authoritativeGoalVersion(goal.goalUpdatedAt) ? (
            <GoalDayReflection
              key={`${goal.id}:${selectedDayKey}`}
              goalId={goal.id}
              dayKey={selectedDayKey}
              dayLabel={goalsDayLabel || selectedDayKey}
              checked={Boolean(goal.completedToday)}
              behaviorStatement={goal.behaviorStatement}
              cadenceKind={goal.cadenceKind || "daily"}
              goalUpdatedAt={authoritativeGoalVersion(goal.goalUpdatedAt)!}
              note={note}
              absenceRevision={
                reflectionsUnavailable
                  ? null
                  : reflectionAbsences.find((item) => item.commitmentId === goal.id && item.localDate === selectedDayKey)
                      ?.revision ?? null
              }
              loadFailed={reflectionsUnavailable}
              initiallyOpen={
                Boolean(expandReflectionGoalId) &&
                expandReflectionGoalId?.toLowerCase() === goal.id.toLowerCase() &&
                dayCurrent
              }
            />
          ) : (
            <div className="mt-3 border-t border-white/10 pt-3">
              <p role="alert" className="text-sm text-stone-300">
                That note could not be confirmed. Try again.
              </p>
              <button
                type="button"
                className="mt-2 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
                onClick={() => void refreshVictorySurfaces()}
              >
                Try again
              </button>
            </div>
          )
        ) : null}
        {dayCurrent && choosingId === goal.id && (goal.activeWins?.length ?? 0) > 1 ? (
          <GoalDayRemovalChooser
            wins={goal.activeWins ?? []}
            onRemove={(win) => submitCircle(goal, "unchecked", win)}
            onKeep={() => setChoosingId(null)}
          />
        ) : null}
      </li>
    );
  }

  return (
    <div className="space-y-4">
      <section aria-labelledby="my-goals-heading">
        <div className="mb-3 flex items-center justify-between gap-3">
          <GoalCategoryInfoButton label="My Main Goals" quote={MAIN_GOALS_INFO_QUOTE} body={MAIN_GOALS_INFO_BODY}>
            <h2 id="my-goals-heading" className="min-w-0 text-xl font-bold tracking-tight text-white">
              My Main Goals
            </h2>
          </GoalCategoryInfoButton>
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
          calendarMarkers={calendarMarkers}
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
            {rows.map((goal) => goalItem(goal, progressKnown, true))}
          </ul>
        )}
        {error ? (
          <div className="mt-2">
            <p role="alert" className="text-sm text-stone-300">
              {error}
            </p>
            {unverifiedIds.size > 0 ? (
              <button
                type="button"
                className="mt-2 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
                onClick={() => void verifySavedProgress()}
              >
                Try again
              </button>
            ) : null}
          </div>
        ) : null}
      </section>

      <VictoryRoomWidgetInstallGuide audience={widgetInstallAudience} />

      {selectedDayKey && (previousReflections.length > 0 || reflectionsUnavailable) ? (
        <details className="rounded-2xl border border-white/10 bg-[#162131] px-4 py-3">
          <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-stone-300">
            Notes from previous goals
          </summary>
          <div className="mt-2 space-y-3">
            {previousReflections.map((note) => (
              <div key={`${note.commitmentId}:${note.localDate}:${note.id}`}>
                <p className="break-words text-sm font-semibold text-stone-200">{note.actionStatement}</p>
                {authoritativeGoalVersion(note.goalUpdatedAt) ? (
                  <GoalDayReflection
                    key={`${note.commitmentId}:${selectedDayKey}:previous`}
                    goalId={note.commitmentId}
                    dayKey={selectedDayKey}
                    dayLabel={goalsDayLabel || selectedDayKey}
                    checked={false}
                    behaviorStatement={note.actionStatement}
                    cadenceKind={note.cadenceKind}
                    goalUpdatedAt={authoritativeGoalVersion(note.goalUpdatedAt)!}
                    note={note}
                    absenceRevision={null}
                    loadFailed={reflectionsUnavailable}
                    removeOnly
                  />
                ) : (
                  <div className="mt-2">
                    <p role="alert" className="text-sm text-stone-300">
                      That note could not be confirmed. Try again.
                    </p>
                    <button
                      type="button"
                      className="mt-2 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
                      onClick={() => void refreshVictorySurfaces()}
                    >
                      Try again
                    </button>
                  </div>
                )}
              </div>
            ))}
            {reflectionsUnavailable && previousReflections.length === 0 ? (
              <p className="text-sm text-stone-400">Previous notes could not be loaded.</p>
            ) : null}
          </div>
        </details>
      ) : null}

      <section aria-labelledby="other-goals-heading">
        <div className="mb-3 flex items-start justify-between gap-3">
          <GoalCategoryInfoButton label="My Other Goals" quote={OTHER_GOALS_INFO_QUOTE} body={OTHER_GOALS_INFO_BODY}>
            <h2 id="other-goals-heading" className="min-w-0 text-xl font-bold tracking-tight text-white">
              My Other Goals
            </h2>
          </GoalCategoryInfoButton>
          <button
            type="button"
            className="inline-flex min-h-11 shrink-0 items-center rounded-xl border border-white/20 px-3 text-base font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
            aria-expanded={otherOpen}
            aria-controls="other-goals-panel"
            onClick={() => setOtherOpen((current) => !current)}
          >
            {otherOpen ? "Hide" : "Show"}
          </button>
        </div>
        {otherOpen ? (
          <div id="other-goals-panel">
            {otherLoading && !otherListReady ? (
              <p
                className="rounded-2xl border border-white/10 bg-[#162131] px-4 py-4 text-base text-stone-300"
                role="status"
                aria-live="polite"
              >
                Loading your other goals.
              </p>
            ) : null}
            {otherError ? (
              <div className="mt-2">
                <p role="alert" className="text-sm text-stone-300">
                  {otherError}
                </p>
                <button
                  type="button"
                  className="mt-2 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
                  onClick={() => retryOtherRead()}
                >
                  Try again
                </button>
              </div>
            ) : null}
            {otherListReady && visibleOtherRows.length === 0 ? (
              <p className="rounded-2xl border border-white/10 bg-[#162131] px-4 py-4 text-base text-stone-300">
                Goals you move here will show up in this list.
              </p>
            ) : null}
            {otherListReady && visibleOtherRows.length > 0 ? (
              <ul className="divide-y divide-white/10 overflow-hidden rounded-2xl border border-white/10 bg-[#162131]">
                {visibleOtherRows.map((goal) => goalItem(goal, !otherLoading))}
              </ul>
            ) : null}
            {otherListReady && otherHasMore ? (
              <button
                type="button"
                className="mt-3 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D] disabled:opacity-60"
                disabled={otherLoading}
                onClick={() => void showMoreOtherGoals()}
              >
                Show more
              </button>
            ) : null}
          </div>
        ) : null}
      </section>

      <Link
        href={withVictoryContext("/dashboard/victory-room/goals", {
          day: selectedDayKey,
          month: calendarMonth ?? undefined,
        })}
        className="flex min-h-12 w-full items-center justify-center rounded-xl border-2 border-[#FF892E] px-4 text-base font-bold text-[#FF892E] hover:bg-[#FF892E]/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
      >
        Manage My Goals
      </Link>
    </div>
  );
}
