"use client";

import type { Dispatch, MutableRefObject, SetStateAction } from "react";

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

export type HeldCompletion = {
  dayKey: string;
  submittedFingerprint: string;
  fingerprint: string;
  row: VictoryRoomGoalRow;
  settled: boolean;
  scope: "main" | "other";
  seq: number;
  epoch: number;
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

export type OtherGoalsCursor = { createdAt: string; id: string };

export type GoalDayCheckCopy = {
  unconfirmed: string;
  unverified: string;
  savedUnverified: string;
  dayChanged: string;
};

export const VICTORY_ROOM_CHECK_COPY: GoalDayCheckCopy = {
  unconfirmed: "Victory Room could not confirm that change.",
  unverified: "Current progress could not be verified.",
  savedUnverified: "Saved. Current progress could not be verified.",
  dayChanged: "That day changed. Refresh Victory Room and try again.",
};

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

export function canonicalRejection(status: number, body: DayCompletionBody | null): string | null {
  if (!body || body.ok !== false || typeof body.error !== "string" || body.error.length === 0) return null;
  const reason = typeof body.reason === "string" ? body.reason : "";
  if (REJECTION_REASONS.has(reason)) return body.error;
  if (status === 400 || status === 401 || status === 403 || status === 409) return body.error;
  return null;
}

export function goalSignature(rows: VictoryRoomGoalRow[]): string {
  return rows
    .map((goal) => `${goal.id}:${goal.fingerprint ?? ""}:${goal.completedToday}:${goal.behaviorStatement}`)
    .join("|");
}

export function circleEligible(goal: VictoryRoomGoalRow): boolean {
  return goal.completionEligible !== false && Boolean(goal.fingerprint);
}

export const circleClass =
  "mt-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]";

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

export async function requestOtherGoalsPage(
  dayKey: string,
  cursor: OtherGoalsCursor | null,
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

export type GoalDayRuntime = {
  todayKey?: string;
  selectedRef: MutableRefObject<string | undefined>;
  dayEpoch: MutableRefObject<number>;
  listBusy: MutableRefObject<boolean>;
  confirmations: MutableRefObject<Map<string, HeldCompletion>>;
  opSeq: MutableRefObject<number>;
  recoveryBaseline: MutableRefObject<string | null>;
  pendingId: string | null;
  holding: boolean;
  unverifiedIds: Set<string>;
  setPendingId: (id: string | null) => void;
  setChoosingId: (id: string | null) => void;
  setHolding: (holding: boolean) => void;
  setError: (message: string | null) => void;
  setUnverifiedIds: Dispatch<SetStateAction<Set<string>>>;
  isOther: (id: string) => boolean;
  applyConfirmed: (row: VictoryRoomGoalRow) => void;
  mainSignature: () => string;
  refresh: () => Promise<void>;
  reconcileOther: (day: string, ambiguous: boolean) => Promise<void>;
  settleObsolete: (forOther: boolean) => Promise<void>;
  release: () => void;
  onCelebrated: (goalId: string) => void;
  copy: GoalDayCheckCopy;
};

function sameVisit(ctx: GoalDayRuntime, epoch: number, day: string): boolean {
  return ctx.dayEpoch.current === epoch && ctx.selectedRef.current === day;
}

function dropUnverified(ctx: GoalDayRuntime, goalId: string) {
  ctx.setUnverifiedIds((current) => {
    if (!current.has(goalId)) return current;
    const next = new Set(current);
    next.delete(goalId);
    return next;
  });
}

export async function submitGoalDayCompletion(
  ctx: GoalDayRuntime,
  goal: VictoryRoomGoalRow,
  desired: "checked" | "unchecked",
  win: { id: string; updatedAt: string } | null,
): Promise<void> {
  const startedDay = goal.renderedLocalDay;
  if (!startedDay || ctx.listBusy.current) return;
  if (ctx.selectedRef.current && startedDay !== ctx.selectedRef.current) return;
  if (ctx.unverifiedIds.has(goal.id)) return;
  const epoch = ctx.dayEpoch.current;
  const forOther = ctx.isOther(goal.id);
  ctx.listBusy.current = true;
  ctx.setPendingId(goal.id);
  ctx.setChoosingId(null);
  ctx.setError(null);
  const actionId = desired === "checked" && !win ? crypto.randomUUID() : null;
  let keepLocked = false;
  try {
    const res = await fetch("/api/v2/goals/day-completion", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        commitmentId: goal.id,
        dayKey: startedDay,
        mode: !ctx.todayKey || startedDay === ctx.todayKey ? "today" : "selected",
        desired,
        fingerprint: goal.fingerprint,
        winId: win?.id,
        expectedUpdatedAt: win?.updatedAt,
        actionId,
      }),
    });
    const body = (await res.json().catch(() => null)) as DayCompletionBody | null;
    if (!sameVisit(ctx, epoch, startedDay)) {
      await ctx.settleObsolete(forOther);
      return;
    }
    const rejected = canonicalRejection(res.status, body);
    if (rejected) {
      ctx.setError(rejected);
      if (forOther) {
        await ctx.reconcileOther(startedDay, false);
        return;
      }
      ctx.recoveryBaseline.current = ctx.mainSignature();
      ctx.setHolding(true);
      keepLocked = true;
      try {
        await ctx.refresh();
      } catch {
        ctx.recoveryBaseline.current = null;
        keepLocked = false;
      }
      return;
    }
    if (!res.ok || !body?.ok || !body.fingerprint) {
      ctx.setUnverifiedIds((current) => new Set(current).add(goal.id));
      ctx.setError(ctx.copy.unconfirmed);
      try {
        await ctx.refresh();
      } catch {
        if (sameVisit(ctx, epoch, startedDay)) ctx.setError(ctx.copy.unverified);
      }
      if (!sameVisit(ctx, epoch, startedDay)) {
        ctx.setError(null);
        dropUnverified(ctx, goal.id);
        await ctx.settleObsolete(forOther);
        return;
      }
      if (forOther) await ctx.reconcileOther(startedDay, true);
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
      ctx.confirmations.current.set(goal.id, {
        dayKey: confirmed.renderedLocalDay,
        submittedFingerprint: goal.fingerprint ?? "",
        fingerprint: confirmed.fingerprint,
        row: confirmed,
        settled: false,
        scope: forOther ? "other" : "main",
        seq: ++ctx.opSeq.current,
        epoch,
      });
    }
    ctx.applyConfirmed(confirmed);
    if (body.checked === true && desired === "checked") ctx.onCelebrated(goal.id);
    try {
      await ctx.refresh();
    } catch {
      if (!sameVisit(ctx, epoch, startedDay)) {
        await ctx.settleObsolete(forOther);
        return;
      }
      const held = ctx.confirmations.current.get(goal.id);
      if (held) held.settled = true;
      ctx.setHolding(false);
      ctx.setUnverifiedIds((current) => new Set(current).add(goal.id));
      ctx.setError(ctx.copy.savedUnverified);
      keepLocked = false;
      return;
    }
    if (!sameVisit(ctx, epoch, startedDay)) {
      await ctx.settleObsolete(forOther);
      return;
    }
    if (forOther) {
      const held = ctx.confirmations.current.get(goal.id);
      if (held) held.settled = true;
      keepLocked = false;
    } else {
      ctx.setHolding(true);
      keepLocked = true;
    }
  } catch {
    if (!sameVisit(ctx, epoch, startedDay)) {
      await ctx.settleObsolete(forOther);
      return;
    }
    ctx.setUnverifiedIds((current) => new Set(current).add(goal.id));
    ctx.setError(ctx.copy.unconfirmed);
    try {
      await ctx.refresh();
    } catch {
      if (sameVisit(ctx, epoch, startedDay)) ctx.setError(ctx.copy.unverified);
    }
    if (!sameVisit(ctx, epoch, startedDay)) {
      ctx.setError(null);
      dropUnverified(ctx, goal.id);
      await ctx.settleObsolete(forOther);
      return;
    }
    if (forOther) await ctx.reconcileOther(startedDay, true);
  } finally {
    if (!keepLocked || (ctx.confirmations.current.size === 0 && !ctx.recoveryBaseline.current)) {
      ctx.release();
    }
  }
}

export function beginGoalDayCircle(
  ctx: GoalDayRuntime,
  goal: VictoryRoomGoalRow,
  submit: (goal: VictoryRoomGoalRow, desired: "checked" | "unchecked", win: { id: string; updatedAt: string } | null) => void,
): void {
  if (ctx.selectedRef.current && goal.renderedLocalDay && goal.renderedLocalDay !== ctx.selectedRef.current) return;
  if (ctx.unverifiedIds.has(goal.id)) return;
  if (ctx.listBusy.current || ctx.pendingId || ctx.holding || !goal.fingerprint || !goal.renderedLocalDay) return;
  if (goal.completedToday) {
    const active = goal.activeWins ?? [];
    if (active.length > 1) {
      ctx.setChoosingId(goal.id);
      ctx.setError(null);
      return;
    }
    const only = active[0];
    if (!only) {
      ctx.setError(ctx.copy.dayChanged);
      void ctx.refresh();
      return;
    }
    submit(goal, "unchecked", only);
    return;
  }
  submit(goal, "checked", goal.restore ?? null);
}

export function GoalDayCircleButton({
  goal,
  done,
  dayLabel,
  pending,
  disabled,
  celebrating,
  onCircle,
}: {
  goal: VictoryRoomGoalRow;
  done: boolean;
  dayLabel: string;
  pending: boolean;
  disabled: boolean;
  celebrating: boolean;
  onCircle: () => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={done}
      aria-busy={pending}
      disabled={disabled}
      aria-label={done ? `Completed ${dayLabel}: ${goal.behaviorStatement}` : `Mark complete for ${dayLabel}: ${goal.behaviorStatement}`}
      className={`${circleClass} ${
        done ? "border-[#FF892E] bg-[#FF892E] text-white" : "border-white/40 bg-transparent text-white/40"
      } ${celebrating ? "vr-complete-pop" : ""}`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onCircle();
      }}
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
  );
}

export function GoalDayRemovalChooser({
  wins,
  onRemove,
  onKeep,
}: {
  wins: VictoryRoomGoalWinChoice[];
  onRemove: (win: VictoryRoomGoalWinChoice) => void;
  onKeep: () => void;
}) {
  return (
    <div className="mt-3 space-y-2 pl-14">
      <p className="text-sm text-stone-300">Which win should be removed?</p>
      {wins.map((win) => (
        <button
          key={win.id}
          type="button"
          className="flex min-h-11 w-full items-center rounded-xl border border-white/15 px-3 text-left text-sm font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E]"
          onClick={() => onRemove(win)}
        >
          {win.title}
        </button>
      ))}
      <button
        type="button"
        className="inline-flex min-h-11 items-center text-sm font-semibold text-stone-300"
        onClick={onKeep}
      >
        Keep them
      </button>
    </div>
  );
}
