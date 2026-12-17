"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { GoalsDayControl } from "@/components/VictoryRoomActiveGoals";
import { VictoryGoalCardActions, type MainRosterReview } from "@/components/VictoryGoalCardActions";
import { GoalObjectiveLine } from "@/components/GoalObjectiveLine";
import {
  beginGoalDayCircle,
  circleEligible,
  goalSignature,
  GoalDayCircleButton,
  GoalDayRemovalChooser,
  requestOtherGoalsPage,
  submitGoalDayCompletion,
  type GoalDayCheckCopy,
  type GoalDayRuntime,
  type HeldCompletion,
  type VictoryRoomGoalRow,
} from "@/components/GoalDayCompletion";
import {
  GoalCategoryInfoButton,
  MAIN_GOALS_INFO_BODY,
  MAIN_GOALS_INFO_QUOTE,
  OTHER_GOALS_INFO_BODY,
  OTHER_GOALS_INFO_QUOTE,
} from "@/components/VictoryRoomInfoButton";
import {
  AMBIGUOUS_CHANGE,
  dedupeGoals,
  readManagedView,
  UNVERIFIED_GOALS,
} from "@/components/manage-goal-request";
import type { SwitchGoalChoice } from "@/components/MainGoalSwitch";
import { withVictoryContext, type VictoryNavigationContext } from "@/lib/member-app-home-path";
import type { ManagedGoalCard } from "@/lib/manage-goal-purpose";

function choiceOf(goal: ManagedGoalCard): SwitchGoalChoice {
  return {
    id: goal.id,
    behaviorStatement: goal.behaviorStatement,
    overarchingObjective: goal.overarchingObjective,
    objectivePosture: goal.objectivePosture,
    updatedAt: goal.updatedAt,
    goalWinCount: goal.goalWinCount,
  };
}

const MANAGE_CHECK_COPY: GoalDayCheckCopy = {
  unconfirmed: "That check could not be confirmed.",
  unverified: "That day's checks could not be verified.",
  savedUnverified: "Saved. That day's checks could not be verified.",
  dayChanged: "That day changed. Refresh and try again.",
};

const DAY_READ_FAILED = "That day's checks could not be loaded.";

export function ManageGoalsExperience(props: {
  mainGoals: ManagedGoalCard[];
  otherGoals: ManagedGoalCard[];
  otherHasMore: boolean;
  otherCursor: { createdAt: string; id: string } | null;
  cap: number | null;
  context: VictoryNavigationContext;
  checksReady?: boolean;
  selectedDayKey?: string;
  todayKey?: string;
  dayLabel?: string;
  calendarMonth?: string | null;
  dayGoals?: VictoryRoomGoalRow[];
}) {
  const [mainGoals, setMainGoals] = useState(props.mainGoals);
  const [otherGoals, setOtherGoals] = useState(props.otherGoals);
  const [hasMore, setHasMore] = useState(props.otherHasMore);
  const [cursor, setCursor] = useState(props.otherCursor);
  const [cap, setCap] = useState(props.cap);
  const [banner, setBanner] = useState<string | null>(null);
  const [dayBanner, setDayBanner] = useState<string | null>(props.checksReady === false ? DAY_READ_FAILED : null);
  const [reading, setReading] = useState(false);
  const [dayRows, setDayRows] = useState<VictoryRoomGoalRow[]>(props.dayGoals ?? []);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [choosingId, setChoosingId] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [holding, setHolding] = useState(false);
  const [unverifiedIds, setUnverifiedIds] = useState<Set<string>>(() => new Set());
  const router = useRouter();
  const pagesLoaded = useRef(1);
  const listBusy = useRef(false);
  const confirmations = useRef(new Map<string, HeldCompletion>());
  const recoveryBaseline = useRef<string | null>(null);
  const opSeq = useRef(0);
  const dayEpoch = useRef(0);
  const selectedRef = useRef(props.selectedDayKey);
  selectedRef.current = props.selectedDayKey;
  const appliedDay = useRef(props.selectedDayKey);
  const epoch = useRef(0);
  const showMoreFlight = useRef(false);
  const extraGen = useRef(0);
  const propsRef = useRef(props);
  propsRef.current = props;
  const mainGoalsRef = useRef(mainGoals);
  mainGoalsRef.current = mainGoals;
  const loadExtraRef = useRef<(day: string) => Promise<void>>(async () => undefined);
  const signature = JSON.stringify({
    main: props.mainGoals.map((goal) => [goal.id, goal.updatedAt, goal.goalWinCount]),
    other: props.otherGoals.map((goal) => [goal.id, goal.updatedAt, goal.goalWinCount]),
    hasMore: props.otherHasMore,
    cursor: props.otherCursor,
  });
  const seen = useRef(signature);
  if (seen.current !== signature) {
    seen.current = signature;
    if (pagesLoaded.current <= 1) {
      setMainGoals(props.mainGoals);
      setOtherGoals(props.otherGoals);
      setHasMore(props.otherHasMore);
      setCursor(props.otherCursor);
      setCap(props.cap);
    } else {
      setMainGoals(props.mainGoals);
      setCap(props.cap);
      setOtherGoals((current) => {
        const firstIds = new Set(props.otherGoals.map((goal) => goal.id.toLowerCase()));
        const extras = current.filter((goal) => !firstIds.has(goal.id.toLowerCase()));
        return dedupeGoals([...props.otherGoals, ...extras]);
      });
    }
  }
  const daySignature = JSON.stringify({
    day: props.selectedDayKey,
    ready: props.checksReady,
    goals: (props.dayGoals ?? []).map((goal) => [goal.id, goal.fingerprint, goal.completedToday, goal.goalWinCount, goal.renderedLocalDay]),
  });
  const seenDay = useRef(daySignature);
  if (seenDay.current !== daySignature) {
    const previousDay = appliedDay.current;
    seenDay.current = daySignature;
    appliedDay.current = props.selectedDayKey;
    if (props.selectedDayKey !== previousDay) dayEpoch.current += 1;
    setDayRows((current) => {
      const incoming = props.dayGoals ?? [];
      if (props.selectedDayKey !== previousDay || pagesLoaded.current <= 1) return incoming;
      const incomingIds = new Set(incoming.map((goal) => goal.id));
      const extra = current.filter(
        (row) => row.renderedLocalDay === props.selectedDayKey && !incomingIds.has(row.id),
      );
      return [...incoming, ...extra];
    });
    setDayBanner(props.checksReady === false ? DAY_READ_FAILED : null);
    setChoosingId(null);
  }

  const mainIds = new Set(mainGoals.map((goal) => goal.id.toLowerCase()));
  const visibleMain = mainGoals.filter((goal) => goal.status === "active");
  const visibleOther = otherGoals.filter((goal) => goal.status === "paused" && !mainIds.has(goal.id.toLowerCase()));
  const atCap = cap != null && visibleMain.length >= cap;
  const mainHref = withVictoryContext("/dashboard/victory-room/goals/new?category=main", props.context);
  const otherHref = withVictoryContext("/dashboard/victory-room/goals/new?category=other", props.context);

  function releaseInteraction() {
    listBusy.current = false;
    setPendingId(null);
    setHolding(false);
  }

  function dayRowFor(card: ManagedGoalCard): VictoryRoomGoalRow | null {
    if (props.checksReady !== true || !props.selectedDayKey) return null;
    const row = dayRows.find((item) => item.id === card.id);
    if (!row || row.id !== card.id || row.renderedLocalDay !== props.selectedDayKey) return null;
    return row;
  }

  function rememberSnapshots(goals: VictoryRoomGoalRow[]) {
    setDayRows((current) => {
      const next = new Map(current.map((row) => [row.id, row]));
      for (const goal of goals) {
        if (goal.id && goal.renderedLocalDay === props.selectedDayKey) next.set(goal.id, goal);
      }
      return [...next.values()];
    });
  }

  useEffect(() => {
    const incoming = props.dayGoals ?? [];
    const pending = confirmations.current;
    const recovering = recoveryBaseline.current;
    if (recovering) {
      if (goalSignature(incoming) === recovering) return;
      recoveryBaseline.current = null;
      pending.clear();
      setCheckError(null);
      releaseInteraction();
      return;
    }
    if (pending.size === 0) return;
    let waiting = false;
    for (const [id, held] of [...pending.entries()]) {
      const row = incoming.find((goal) => goal.id === id);
      if (!row || row.renderedLocalDay !== held.dayKey) {
        pending.delete(id);
        continue;
      }
      const staleEcho = held.submittedFingerprint !== held.fingerprint && row.fingerprint === held.submittedFingerprint;
      if (staleEcho) {
        waiting = true;
        continue;
      }
      held.settled = true;
      pending.delete(id);
    }
    if (!waiting) releaseInteraction();
  }, [props.dayGoals]);

  useEffect(() => {
    if (!props.selectedDayKey || pagesLoaded.current <= 1) return;
    void loadExtraRef.current(props.selectedDayKey);
  }, [props.selectedDayKey]);

  const seenMembership = useRef<string | null>(null);
  useEffect(() => {
    const key = `${props.otherGoals.map((goal) => goal.id).join(",")}:${props.otherCursor?.createdAt ?? ""}:${props.otherCursor?.id ?? ""}`;
    if (seenMembership.current === null || seenMembership.current === key) {
      seenMembership.current = key;
      return;
    }
    seenMembership.current = key;
    if (pagesLoaded.current > 1 && props.selectedDayKey) void loadExtraRef.current(props.selectedDayKey);
  }, [props.otherGoals, props.otherCursor, props.selectedDayKey]);

  useEffect(() => {
    if (!holding) return;
    const timer = window.setTimeout(() => {
      for (const held of confirmations.current.values()) held.settled = true;
      listBusy.current = false;
      setPendingId(null);
      setHolding(false);
      setCheckError((current) => current ?? "That day's checks are still catching up. Your saved change is shown.");
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [holding]);

  function completionRuntime(): GoalDayRuntime {
    return {
      todayKey: props.todayKey,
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
      setError: setCheckError,
      setUnverifiedIds,
      isOther: (id) => otherGoals.some((goal) => goal.id === id && goal.status === "paused"),
      applyConfirmed: (confirmed) => {
        rememberSnapshots([confirmed]);
        const patch = (card: ManagedGoalCard) =>
          card.id === confirmed.id ? { ...card, goalWinCount: confirmed.goalWinCount } : card;
        setMainGoals((current) => current.map(patch));
        setOtherGoals((current) => current.map(patch));
      },
      mainSignature: () => goalSignature(props.dayGoals ?? []),
      refresh: async () => {
        router.refresh();
      },
      reconcileOther: async (day) => {
        if (selectedRef.current !== day) return;
        if (pagesLoaded.current > 1) {
          await loadExtraRef.current(day);
          return;
        }
        const page = await requestOtherGoalsPage(day, null);
        if (selectedRef.current !== day) return;
        if (!page.ok) {
          setDayBanner(DAY_READ_FAILED);
          return;
        }
        rememberSnapshots(page.goals.filter((goal) => goal.renderedLocalDay === day));
        setDayBanner(null);
      },
      settleObsolete: async () => {
        setCheckError(null);
        releaseInteraction();
        const day = selectedRef.current;
        if (day && pagesLoaded.current > 1) await loadExtraRef.current(day);
      },
      release: releaseInteraction,
      onCelebrated: () => undefined,
      copy: MANAGE_CHECK_COPY,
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

  async function readPausedDepth(depth: number, ticket: number) {
    let nextCursor: { createdAt: string; id: string } | null = null;
    let rows: ManagedGoalCard[] = [];
    let more = false;
    let pages = 0;
    for (let index = 0; index < depth; index += 1) {
      const query = nextCursor
        ? `view=paused&createdAt=${encodeURIComponent(nextCursor.createdAt)}&id=${encodeURIComponent(nextCursor.id)}`
        : "view=paused";
      const page = await readManagedView(query);
      if (ticket !== epoch.current) return null;
      if (!page.ok || page.view !== "paused") return { ok: false as const };
      rows = dedupeGoals([...rows, ...page.goals]);
      more = page.hasMore;
      nextCursor = page.nextCursor;
      pages += 1;
      if (!more) break;
    }
    return { ok: true as const, rows, more, nextCursor, pages };
  }

  function applyLoadedRoster(
    activeGoals: ManagedGoalCard[],
    capValue: number | null,
    paused: { rows: ManagedGoalCard[]; more: boolean; nextCursor: { createdAt: string; id: string } | null; pages: number },
  ) {
    const ids = new Set(activeGoals.map((goal) => goal.id.toLowerCase()));
    setMainGoals(activeGoals.filter((goal) => goal.status === "active"));
    setOtherGoals(paused.rows.filter((goal) => goal.status === "paused" && !ids.has(goal.id.toLowerCase())));
    setHasMore(paused.more && paused.nextCursor != null);
    setCursor(paused.nextCursor);
    setCap(capValue);
    pagesLoaded.current = Math.max(1, paused.pages);
    const live = new Set(
      [...activeGoals, ...paused.rows]
        .filter((goal) => goal.status === "active" || goal.status === "paused")
        .map((goal) => goal.id),
    );
    setDayRows((current) => current.filter((row) => live.has(row.id) && row.renderedLocalDay === props.selectedDayKey));
  }

  async function reload(depth: number, clearOnSuccess: boolean) {
    const ticket = ++epoch.current;
    setReading(true);
    const active = await readManagedView("view=active");
    if (ticket !== epoch.current) return;
    if (!active.ok || active.view !== "active") {
      setBanner(UNVERIFIED_GOALS);
      setReading(false);
      return;
    }
    const paused = await readPausedDepth(depth, ticket);
    if (ticket !== epoch.current || paused == null) return;
    if (!paused.ok) {
      setBanner(UNVERIFIED_GOALS);
      setReading(false);
      return;
    }
    applyLoadedRoster(active.goals, active.cap, paused);
    if (clearOnSuccess) setBanner(null);
    setReading(false);
    router.refresh();
  }

  async function loadExtraPages(day: string) {
    const depth = pagesLoaded.current - 1;
    const start = propsRef.current.otherCursor;
    if (depth < 1 || !start || selectedRef.current !== day) return;
    const gen = ++extraGen.current;
    const loadEpoch = dayEpoch.current;
    const loadSeq = opSeq.current;
    setReading(true);
    setChoosingId(null);
    let pageCursor: { createdAt: string; id: string } | null = start;
    const extras: ManagedGoalCard[] = [];
    const snapshots: VictoryRoomGoalRow[] = [];
    let failed = false;
    let mismatched = false;
    let more = false;
    let next: { createdAt: string; id: string } | null = null;
    let pages = 0;
    const stale = () => gen !== extraGen.current || selectedRef.current !== day || dayEpoch.current !== loadEpoch;
    const abandon = () => {
      if (gen === extraGen.current) setReading(false);
    };
    for (let index = 0; index < depth && pageCursor; index += 1) {
      const management = await readManagedView(
        `view=paused&createdAt=${encodeURIComponent(pageCursor.createdAt)}&id=${encodeURIComponent(pageCursor.id)}`,
      );
      if (stale()) {
        abandon();
        return;
      }
      if (!management.ok || management.view !== "paused") {
        failed = true;
        break;
      }
      const dayPage = await requestOtherGoalsPage(day, pageCursor);
      if (stale()) {
        abandon();
        return;
      }
      const mainIds = new Set(mainGoalsRef.current.map((goal) => goal.id.toLowerCase()));
      const firstIds = new Set(propsRef.current.otherGoals.map((goal) => goal.id.toLowerCase()));
      const accepted = management.goals.filter(
        (goal) => goal.status === "paused" && !mainIds.has(goal.id.toLowerCase()) && !firstIds.has(goal.id.toLowerCase()),
      );
      extras.push(...accepted);
      if (!dayPage.ok) failed = true;
      else {
        const byId = new Map(
          dayPage.goals.filter((goal) => goal.id && goal.renderedLocalDay === day).map((goal) => [goal.id, goal]),
        );
        for (const goal of accepted) {
          const snap = byId.get(goal.id);
          if (snap && snap.id === goal.id) snapshots.push(snap);
          else mismatched = true;
        }
      }
      more = management.hasMore;
      next = management.nextCursor;
      pages += 1;
      if (!more || !next) break;
      pageCursor = next;
    }
    if (stale()) {
      abandon();
      return;
    }
    const counted = extras.map((card) => {
      const held = confirmations.current.get(card.id);
      if (held && held.dayKey === day && held.epoch === loadEpoch && held.seq > loadSeq) {
        return { ...card, goalWinCount: held.row.goalWinCount };
      }
      const snap = snapshots.find((row) => row.id === card.id);
      return snap && typeof snap.goalWinCount === "number" ? { ...card, goalWinCount: snap.goalWinCount } : card;
    });
    if (pages > 0) {
      setOtherGoals((current) => {
        const firstIds = new Set(propsRef.current.otherGoals.map((goal) => goal.id.toLowerCase()));
        const first = current.filter((goal) => firstIds.has(goal.id.toLowerCase()));
        return dedupeGoals([...(first.length > 0 ? first : propsRef.current.otherGoals), ...counted]);
      });
      setCursor(more && next ? next : null);
      setHasMore(Boolean(more && next));
      pagesLoaded.current = 1 + pages;
    }
    setDayRows((current) => {
      const firstIds = new Set((propsRef.current.dayGoals ?? []).map((goal) => goal.id));
      const nextRows = new Map(
        current.filter((row) => row.renderedLocalDay === day && firstIds.has(row.id)).map((row) => [row.id, row]),
      );
      for (const snap of snapshots) {
        const held = confirmations.current.get(snap.id);
        if (held && held.dayKey === day && held.epoch === loadEpoch && held.seq > loadSeq) nextRows.set(snap.id, held.row);
        else {
          nextRows.set(snap.id, snap);
          if (held) confirmations.current.delete(snap.id);
        }
      }
      return [...nextRows.values()];
    });
    if (propsRef.current.checksReady === false || failed) setDayBanner(DAY_READ_FAILED);
    else if (mismatched) setDayBanner("That day's checks could not be matched. Try again.");
    else {
      setDayBanner(null);
      setUnverifiedIds((current) => {
        const nextIds = new Set(current);
        for (const snap of snapshots) nextIds.delete(snap.id);
        return nextIds;
      });
    }
    setReading(false);
  }
  loadExtraRef.current = loadExtraPages;

  async function showMore() {
    if (!cursor || reading || showMoreFlight.current) return;
    const ticket = epoch.current;
    const readGen = extraGen.current;
    const pageCursor = cursor;
    const dayKey = props.selectedDayKey;
    showMoreFlight.current = true;
    setReading(true);
    const page = await readManagedView(
      `view=paused&createdAt=${encodeURIComponent(pageCursor.createdAt)}&id=${encodeURIComponent(pageCursor.id)}`,
    );
    if (ticket !== epoch.current || readGen !== extraGen.current) {
      showMoreFlight.current = false;
      return;
    }
    if (!page.ok || page.view !== "paused") {
      showMoreFlight.current = false;
      setReading(false);
      setBanner("That page could not be loaded.");
      return;
    }
    let snapshots = new Map<string, VictoryRoomGoalRow>();
    if (dayKey) {
      let dayPage = await requestOtherGoalsPage(dayKey, pageCursor);
      if (ticket !== epoch.current || readGen !== extraGen.current || selectedRef.current !== dayKey) {
        showMoreFlight.current = false;
        return;
      }
      if (dayPage.ok) {
        const rows = dayPage.goals;
        const missing = page.goals.some((goal) => !rows.some((row) => row.id === goal.id));
        if (missing) dayPage = await requestOtherGoalsPage(dayKey, pageCursor);
      }
      if (ticket !== epoch.current || readGen !== extraGen.current || selectedRef.current !== dayKey) {
        showMoreFlight.current = false;
        return;
      }
      if (!dayPage.ok) setDayBanner(DAY_READ_FAILED);
      else {
        const byId = new Map(dayPage.goals.filter((goal) => goal.id && goal.renderedLocalDay === dayKey).map((goal) => [goal.id, goal]));
        snapshots = new Map(
          page.goals.flatMap((goal) => {
            const snap = byId.get(goal.id);
            return snap && snap.id === goal.id ? [[goal.id, snap] as const] : [];
          }),
        );
        if (page.goals.some((goal) => !snapshots.has(goal.id))) setDayBanner("That day's checks could not be matched. Try again.");
        else setDayBanner(null);
      }
    }
    showMoreFlight.current = false;
    setReading(false);
    setOtherGoals((current) =>
      dedupeGoals([
        ...current,
        ...page.goals.map((goal) => {
          const snap = snapshots.get(goal.id);
          return snap && typeof snap.goalWinCount === "number" ? { ...goal, goalWinCount: snap.goalWinCount } : goal;
        }),
      ]),
    );
    if (snapshots.size > 0) rememberSnapshots([...snapshots.values()]);
    setHasMore(page.hasMore && page.nextCursor != null);
    setCursor(page.nextCursor);
    pagesLoaded.current += 1;
    setBanner(null);
  }

  function mainMembershipChanged(next: ManagedGoalCard[]) {
    const current = mainGoalsRef.current.filter((goal) => goal.status === "active");
    if (current.length !== next.length) return true;
    const ids = new Set(current.map((goal) => goal.id.toLowerCase()));
    return next.some((goal) => !ids.has(goal.id.toLowerCase()));
  }

  async function reconcileChangedGroups(activeGoals: ManagedGoalCard[], capValue: number | null) {
    const ticket = ++epoch.current;
    setReading(true);
    const paused = await readPausedDepth(pagesLoaded.current, ticket);
    if (ticket !== epoch.current || paused == null) return false;
    if (!paused.ok) {
      setBanner(UNVERIFIED_GOALS);
      setReading(false);
      return false;
    }
    applyLoadedRoster(activeGoals, capValue, paused);
    setReading(false);
    router.refresh();
    return true;
  }

  async function rosterFor(incomingId: string): Promise<MainRosterReview> {
    const [active, incoming] = await Promise.all([
      readManagedView("view=active"),
      readManagedView(`view=goal&id=${encodeURIComponent(incomingId)}`),
    ]);
    if (!active.ok || active.view !== "active" || active.cap == null) return { kind: "unreadable" };
    if (!incoming.ok || incoming.view !== "goal") return { kind: "unreadable" };
    const mains = active.goals.filter((goal) => goal.status === "active");
    const membershipChanged = mainMembershipChanged(mains);
    setMainGoals(mains);
    setCap(active.cap);
    if (!incoming.goal) {
      setOtherGoals((current) => current.filter((goal) => goal.id !== incomingId));
      if (membershipChanged && !(await reconcileChangedGroups(active.goals, active.cap))) return { kind: "unreadable" };
      return { kind: "closed", message: "That goal is no longer available." };
    }
    if (incoming.goal.status === "active") {
      setOtherGoals((current) => current.filter((goal) => goal.id !== incomingId));
      if (!mains.some((goal) => goal.id === incoming.goal!.id)) setMainGoals([...mains, incoming.goal]);
      if (membershipChanged && !(await reconcileChangedGroups(active.goals, active.cap))) return { kind: "unreadable" };
      return { kind: "closed", message: "That goal is already a Main Goal." };
    }
    if (incoming.goal.status !== "paused") {
      setOtherGoals((current) => current.filter((goal) => goal.id !== incomingId));
      if (membershipChanged && !(await reconcileChangedGroups(active.goals, active.cap))) return { kind: "unreadable" };
      return { kind: "closed", message: "That goal can no longer become a Main Goal." };
    }
    setOtherGoals((current) => current.map((goal) => (goal.id === incomingId ? incoming.goal! : goal)));
    if (mains.length >= active.cap) {
      if (membershipChanged && !(await reconcileChangedGroups(active.goals, active.cap))) return { kind: "unreadable" };
      return { kind: "full", choices: mains.map(choiceOf) };
    }
    const ticket = ++epoch.current;
    setReading(true);
    const paused = await readPausedDepth(pagesLoaded.current, ticket);
    if (ticket !== epoch.current || paused == null) return { kind: "unreadable" };
    if (!paused.ok) {
      setBanner(UNVERIFIED_GOALS);
      setReading(false);
      return { kind: "unreadable" };
    }
    applyLoadedRoster(active.goals, active.cap, paused);
    setReading(false);
    router.refresh();
    return { kind: "room" };
  }

  function goalCard(goal: ManagedGoalCard, category: "main" | "other") {
    const day = dayRowFor(goal);
    const showCircle = Boolean(day && circleEligible(day));
    const done = Boolean(showCircle && day?.completedToday);
    const dayLabel = !props.selectedDayKey || !props.todayKey || props.selectedDayKey === props.todayKey ? "today" : props.dayLabel ?? props.selectedDayKey;
    const choosing = Boolean(day && choosingId === day.id && (day.activeWins?.length ?? 0) > 1);
    return (
      <li key={goal.id} className="py-4">
        <div className="flex items-start gap-3">
          {showCircle && day ? (
            <GoalDayCircleButton
              goal={day}
              done={done}
              dayLabel={dayLabel}
              pending={pendingId === day.id}
              disabled={pendingId !== null || holding || unverifiedIds.has(day.id)}
              celebrating={false}
              onCircle={() => onCircle(day)}
            />
          ) : null}
          <div className="min-w-0 flex-1">
            <GoalObjectiveLine
              posture={goal.objectivePosture}
              text={goal.overarchingObjective}
              className="break-words text-sm text-stone-300"
            />
            <p className="mt-1 break-words text-lg font-bold text-white">{goal.behaviorStatement}</p>
            <VictoryGoalCardActions
              goal={goal}
              category={category}
              atCap={atCap}
              mainChoices={visibleMain.map(choiceOf)}
              context={props.context}
              onRoster={() => rosterFor(goal.id)}
              onSettled={(result) => {
                if (result === "unknown") setBanner(AMBIGUOUS_CHANGE);
                else setBanner(null);
                void reload(pagesLoaded.current, result === "saved");
              }}
            />
          </div>
        </div>
        {choosing && day ? (
          <GoalDayRemovalChooser
            wins={day.activeWins ?? []}
            onRemove={(win) => submitCircle(day, "unchecked", win)}
            onKeep={() => setChoosingId(null)}
          />
        ) : null}
      </li>
    );
  }

  return (
    <div className="space-y-5">
      {props.dayLabel && props.selectedDayKey && props.todayKey ? (
        <GoalsDayControl
          label={props.dayLabel}
          selectedDayKey={props.selectedDayKey}
          todayKey={props.todayKey}
          returnToTodayHref="/dashboard/victory-room/goals"
          calendarMonth={props.calendarMonth}
          calendarPath="/dashboard/victory-room/goals"
        />
      ) : null}
      {dayBanner ? (
        <div role="alert" className="rounded-2xl border border-white/10 bg-[#121a27] px-4 py-3">
          <p className="text-sm text-stone-200">{dayBanner}</p>
          <button
            type="button"
            className="mt-2 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E]"
            onClick={() => {
              router.refresh();
              const day = selectedRef.current;
              if (day && pagesLoaded.current > 1) void loadExtraRef.current(day);
            }}
          >
            Try again
          </button>
        </div>
      ) : null}
      {checkError ? (
        <p role="alert" className="text-sm text-stone-300">
          {checkError}
        </p>
      ) : null}
      {banner ? (
        <div role="alert" className="rounded-2xl border border-white/10 bg-[#121a27] px-4 py-3">
          <p className="text-sm text-stone-200">{banner}</p>
          <button
            type="button"
            className="mt-2 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E]"
            onClick={() => void reload(pagesLoaded.current, true)}
          >
            Try again
          </button>
        </div>
      ) : null}
      <section aria-labelledby="main-goals-heading" className="rounded-2xl border border-white/10 bg-[#162131] p-4 sm:p-5">
        <div className="flex items-center justify-between gap-3">
          <GoalCategoryInfoButton label="My Main Goals" quote={MAIN_GOALS_INFO_QUOTE} body={MAIN_GOALS_INFO_BODY}>
            <h2 id="main-goals-heading" className="min-w-0 text-xl font-bold text-white">
              My Main Goals
            </h2>
          </GoalCategoryInfoButton>
          <Link href={mainHref} className="inline-flex min-h-11 shrink-0 items-center text-base font-bold text-[#FF892E]">
            Add Main Goal
          </Link>
        </div>
        {visibleMain.length === 0 ? (
          <p className="mt-3 text-base text-stone-300">You do not have a Main Goal yet.</p>
        ) : (
          <ul className="mt-2 divide-y divide-white/10">{visibleMain.map((goal) => goalCard(goal, "main"))}</ul>
        )}
      </section>
      <section aria-labelledby="other-goals-heading" className="rounded-2xl border border-white/10 bg-[#162131] p-4 sm:p-5">
        <div className="flex items-center justify-between gap-3">
          <GoalCategoryInfoButton label="My Other Goals" quote={OTHER_GOALS_INFO_QUOTE} body={OTHER_GOALS_INFO_BODY}>
            <h2 id="other-goals-heading" className="min-w-0 text-xl font-bold text-white">
              My Other Goals
            </h2>
          </GoalCategoryInfoButton>
          <Link href={otherHref} className="inline-flex min-h-11 shrink-0 items-center text-base font-bold text-[#FF892E]">
            Add Other Goal
          </Link>
        </div>
        {visibleOther.length === 0 ? (
          <p className="mt-3 text-base text-stone-300">Goals you move here will show up in this list.</p>
        ) : (
          <ul className="mt-2 divide-y divide-white/10">{visibleOther.map((goal) => goalCard(goal, "other"))}</ul>
        )}
        {hasMore ? (
          <button
            type="button"
            className="mt-3 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] disabled:opacity-60"
            disabled={reading}
            onClick={() => void showMore()}
          >
            Show more
          </button>
        ) : null}
      </section>
    </div>
  );
}
