"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { refreshVictorySurfaces } from "@/app/dashboard/victory-room/refresh-action";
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
import { withVictoryContext } from "@/lib/member-app-home-path";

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
  status?: string;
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
  goalsDayLabel?: string;
  selectedDayKey?: string;
  todayKey?: string;
  returnToTodayHref?: string;
  calendarMonth?: string | null;
  calendarMarkers?: Record<string, { count: number; hasGoalWin: boolean; hasProudMoment: boolean }>;
};

type DayCompletionBody = {
  ok?: boolean;
  error?: string;
  reason?: string;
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
  scope: "main" | "other";
  seq: number;
  epoch: number;
};

function victoryRoomWinCount(count: number | null | undefined): string | null {
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
  return count === 1 ? "1 Goal Win" : `${count} Goal Wins`;
}

const RECONCILE_LIMIT_MS = 4000;

const REJECTION_REASONS = new Set([
  "invalid_input",
  "invalid_day",
  "future",
  "stale_today",
  "stale",
  "ineligible",
  "not_found",
  "account_deletion_blocked",
  "conflict",
  "database_failure",
]);

function canonicalRejection(status: number, body: DayCompletionBody | null): string | null {
  if (!body || body.ok !== false || typeof body.error !== "string" || body.error.length === 0) return null;
  const reason = typeof body.reason === "string" ? body.reason : "";
  if (REJECTION_REASONS.has(reason)) return body.error;
  if (status === 400 || status === 401 || status === 403 || status === 409) return body.error;
  return null;
}

function goalSignature(rows: VictoryRoomGoalRow[]): string {
  return rows
    .map((goal) => `${goal.id}:${goal.fingerprint ?? ""}:${goal.completedToday}:${goal.behaviorStatement}`)
    .join("|");
}

function circleEligible(goal: VictoryRoomGoalRow): boolean {
  return goal.completionEligible !== false && Boolean(goal.fingerprint);
}

const circleClass =
  "mt-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

type OtherGoalsCursor = { createdAt: string; id: string };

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

function asOtherGoal(value: unknown): VictoryRoomGoalRow | null {
  if (!value || typeof value !== "object") return null;
  const goal = value as Partial<VictoryRoomGoalRow>;
  if (typeof goal.id !== "string" || typeof goal.behaviorStatement !== "string") return null;
  return {
    id: goal.id,
    behaviorStatement: goal.behaviorStatement,
    overarchingObjective: typeof goal.overarchingObjective === "string" ? goal.overarchingObjective : null,
    objectivePosture: typeof goal.objectivePosture === "string" ? goal.objectivePosture : null,
    displayTitle: typeof goal.displayTitle === "string" ? goal.displayTitle : undefined,
    goalWinCount: typeof goal.goalWinCount === "number" ? goal.goalWinCount : null,
    completedToday: goal.completedToday === true,
    cadenceKind: typeof goal.cadenceKind === "string" ? goal.cadenceKind : null,
    completionEligible: goal.completionEligible === true,
    status: typeof goal.status === "string" ? goal.status : undefined,
    goalUpdatedAt: typeof goal.goalUpdatedAt === "string" ? goal.goalUpdatedAt : undefined,
    renderedLocalDay: typeof goal.renderedLocalDay === "string" ? goal.renderedLocalDay : undefined,
    fingerprint: typeof goal.fingerprint === "string" ? goal.fingerprint : "",
    activeWins: Array.isArray(goal.activeWins) ? goal.activeWins : [],
    restore: goal.restore ?? null,
  };
}

async function requestOtherGoalsPage(
  dayKey: string,
  cursor: OtherGoalsCursor | null
): Promise<
  | { ok: true; goals: VictoryRoomGoalRow[]; hasMore: boolean; nextCursor: OtherGoalsCursor | null }
  | { ok: false; error: string }
> {
  const params = new URLSearchParams({ dayKey });
  if (cursor) {
    params.set("createdAt", cursor.createdAt);
    params.set("id", cursor.id);
  }
  const res = await fetch(`/api/v2/goals/day-completion?${params.toString()}`, {
    method: "GET",
    cache: "no-store",
  });
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    goals?: unknown[];
    hasMore?: boolean;
    nextCursor?: OtherGoalsCursor | null;
  } | null;
  if (!res.ok || !body?.ok || !Array.isArray(body.goals)) {
    return { ok: false, error: body?.error || "Your other goals could not be loaded." };
  }
  if (body.goals.length > 10) {
    return { ok: false, error: "Your other goals could not be loaded." };
  }
  const goals = body.goals.map(asOtherGoal);
  if (goals.some((goal) => goal == null)) {
    return { ok: false, error: "Your other goals could not be loaded." };
  }
  const next = body.nextCursor;
  const nextCursor =
    next && typeof next.createdAt === "string" && typeof next.id === "string"
      ? { createdAt: next.createdAt, id: next.id }
      : null;
  return {
    ok: true,
    goals: goals.filter((goal): goal is VictoryRoomGoalRow => goal != null),
    hasMore: body.hasMore === true && nextCursor != null,
    nextCursor,
  };
}

function GoalsDayControl({
  label,
  selectedDayKey,
  todayKey,
  returnToTodayHref,
  calendarMonth,
  calendarMarkers,
}: {
  label: string;
  selectedDayKey?: string;
  todayKey?: string;
  returnToTodayHref?: string;
  calendarMonth?: string | null;
  calendarMarkers?: Record<string, { count: number; hasGoalWin: boolean; hasProudMoment: boolean }>;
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

  function sameVisit(epoch: number, day: string): boolean {
    return dayEpoch.current === epoch && selectedRef.current === day;
  }

  async function submitCircle(
    goal: VictoryRoomGoalRow,
    desired: "checked" | "unchecked",
    win: { id: string; updatedAt: string } | null
  ) {
    const startedDay = goal.renderedLocalDay;
    if (!startedDay || listBusy.current) return;
    if (selectedRef.current && startedDay !== selectedRef.current) return;
    if (unverifiedIds.has(goal.id)) return;
    const epoch = dayEpoch.current;
    const forOther = otherRowsRef.current.some((row) => row.id === goal.id);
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
          dayKey: startedDay,
          mode: !todayKey || startedDay === todayKey ? "today" : "selected",
          desired,
          fingerprint: goal.fingerprint,
          winId: win?.id,
          expectedUpdatedAt: win?.updatedAt,
          actionId,
        }),
      });
      const body = (await res.json().catch(() => null)) as DayCompletionBody | null;
      if (!sameVisit(epoch, startedDay)) {
        await settleObsoleteVisit(forOther);
        return;
      }
      const rejected = canonicalRejection(res.status, body);
      if (rejected) {
        setError(rejected);
        if (forOther) {
          await reconcileOther(startedDay, false);
          return;
        }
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
      if (!res.ok || !body?.ok || !body.fingerprint) {
        setUnverifiedIds((current) => new Set(current).add(goal.id));
        setError("Victory Room could not confirm that change.");
        try {
          await refreshVictorySurfaces();
        } catch {
          if (sameVisit(epoch, startedDay)) setError("Current progress could not be verified.");
        }
        if (!sameVisit(epoch, startedDay)) {
          setError(null);
          setUnverifiedIds((current) => {
            if (!current.has(goal.id)) return current;
            const next = new Set(current);
            next.delete(goal.id);
            return next;
          });
          await settleObsoleteVisit(forOther);
          return;
        }
        if (forOther) await reconcileOther(startedDay, true);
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
          scope: forOther ? "other" : "main",
          seq: ++opSeq.current,
          epoch,
        });
      }
      setRows((current) => current.map((item) => (item.id === goal.id ? confirmed : item)));
      setOtherRows((current) => current.map((item) => (item.id === goal.id ? confirmed : item)));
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
      try {
        await refreshVictorySurfaces();
      } catch {
        if (!sameVisit(epoch, startedDay)) {
          await settleObsoleteVisit(forOther);
          return;
        }
        const held = confirmations.current.get(goal.id);
        if (held) held.settled = true;
        setHolding(false);
        setUnverifiedIds((current) => new Set(current).add(goal.id));
        setError("Saved. Current progress could not be verified.");
        keepLocked = false;
        return;
      }
      if (!sameVisit(epoch, startedDay)) {
        await settleObsoleteVisit(forOther);
        return;
      }
      if (forOther) {
        const held = confirmations.current.get(goal.id);
        if (held) held.settled = true;
        keepLocked = false;
      } else {
        setHolding(true);
        keepLocked = true;
      }
    } catch {
      if (!sameVisit(epoch, startedDay)) {
        await settleObsoleteVisit(forOther);
        return;
      }
      setUnverifiedIds((current) => new Set(current).add(goal.id));
      setError("Victory Room could not confirm that change.");
      try {
        await refreshVictorySurfaces();
      } catch {
        if (sameVisit(epoch, startedDay)) setError("Current progress could not be verified.");
      }
      if (!sameVisit(epoch, startedDay)) {
        setError(null);
        setUnverifiedIds((current) => {
          if (!current.has(goal.id)) return current;
          const next = new Set(current);
          next.delete(goal.id);
          return next;
        });
        await settleObsoleteVisit(forOther);
        return;
      }
      if (forOther) await reconcileOther(startedDay, true);
    } finally {
      if (!keepLocked || (confirmations.current.size === 0 && !recoveryBaseline.current)) {
        releaseInteraction();
      }
    }
  }

  function onCircle(goal: VictoryRoomGoalRow) {
    if (selectedRef.current && goal.renderedLocalDay && goal.renderedLocalDay !== selectedRef.current) return;
    if (unverifiedIds.has(goal.id)) return;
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

  const otherListReady = otherOpen && otherReadyDay === selectedDayKey;
  const visibleOtherRows = otherRows.filter((row) => !selectedDayKey || trackableOther(row, selectedDayKey));

  function goalItem(goal: VictoryRoomGoalRow, circlesEnabled: boolean) {
    const wins = victoryRoomWinCount(goal.goalWinCount);
    const dayCurrent = !selectedDayKey || !goal.renderedLocalDay || goal.renderedLocalDay === selectedDayKey;
    const showCircle = circlesEnabled && dayCurrent && circleEligible(goal);
    const locked = unverifiedIds.has(goal.id);
    const done = showCircle && goal.completedToday;
    const dayLabel = viewingToday ? "today" : goalsDayLabel;
    return (
      <li key={goal.id} className="px-3 py-3.5 sm:px-4">
        <div className="flex items-start gap-3">
          {showCircle ? (
            <button
              type="button"
              role="checkbox"
              aria-checked={done}
              aria-busy={pendingId === goal.id}
              disabled={pendingId !== null || holding || locked}
              aria-label={
                done
                  ? `Completed ${dayLabel}: ${goal.behaviorStatement}`
                  : `Mark complete for ${dayLabel}: ${goal.behaviorStatement}`
              }
              className={`${circleClass} ${
                done
                  ? "border-[#FF892E] bg-[#FF892E] text-white"
                  : "border-white/40 bg-transparent text-white/40"
              } ${celebratingId === goal.id ? "vr-complete-pop" : ""}`}
              onClick={() => onCircle(goal)}
            >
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
              <span className="sr-only">{done ? `Completed ${dayLabel}` : `Not completed ${dayLabel}`}</span>
            </button>
          ) : null}
          <div className="min-w-0 flex-1">
            <GoalObjectiveLine
              posture={goal.objectivePosture}
              text={goal.overarchingObjective}
              className="mb-1 break-words text-sm leading-snug text-stone-400"
            />
            <p className="break-words text-lg font-bold leading-snug text-white">{goal.behaviorStatement}</p>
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
        {dayCurrent && choosingId === goal.id && (goal.activeWins?.length ?? 0) > 1 ? (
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
            {rows.map((goal) => goalItem(goal, progressKnown))}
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
