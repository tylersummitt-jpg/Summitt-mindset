"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { VictoryGoalCardActions } from "@/components/VictoryGoalCardActions";
import { GoalObjectiveLine } from "@/components/GoalObjectiveLine";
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

export function ManageGoalsExperience(props: {
  mainGoals: ManagedGoalCard[];
  otherGoals: ManagedGoalCard[];
  otherHasMore: boolean;
  otherCursor: { createdAt: string; id: string } | null;
  cap: number | null;
  context: VictoryNavigationContext;
}) {
  const [mainGoals, setMainGoals] = useState(props.mainGoals);
  const [otherGoals, setOtherGoals] = useState(props.otherGoals);
  const [hasMore, setHasMore] = useState(props.otherHasMore);
  const [cursor, setCursor] = useState(props.otherCursor);
  const [cap, setCap] = useState(props.cap);
  const [banner, setBanner] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const pagesLoaded = useRef(1);
  const epoch = useRef(0);
  const showMoreFlight = useRef(false);
  const signature = JSON.stringify({
    main: props.mainGoals.map((goal) => [goal.id, goal.updatedAt, goal.goalWinCount]),
    other: props.otherGoals.map((goal) => [goal.id, goal.updatedAt, goal.goalWinCount]),
    hasMore: props.otherHasMore,
    cursor: props.otherCursor,
  });
  const seen = useRef(signature);
  if (seen.current !== signature && pagesLoaded.current <= 1) {
    seen.current = signature;
    setMainGoals(props.mainGoals);
    setOtherGoals(props.otherGoals);
    setHasMore(props.otherHasMore);
    setCursor(props.otherCursor);
    setCap(props.cap);
  }

  const mainIds = new Set(mainGoals.map((goal) => goal.id.toLowerCase()));
  const visibleMain = mainGoals.filter((goal) => goal.status === "active");
  const visibleOther = otherGoals.filter((goal) => goal.status === "paused" && !mainIds.has(goal.id.toLowerCase()));
  const atCap = cap != null && visibleMain.length >= cap;
  const mainHref = withVictoryContext("/dashboard/victory-room/goals/new?category=main", props.context);
  const otherHref = withVictoryContext("/dashboard/victory-room/goals/new?category=other", props.context);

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
    let nextCursor: { createdAt: string; id: string } | null = null;
    let rows: ManagedGoalCard[] = [];
    let more = false;
    let pages = 0;
    for (let index = 0; index < depth; index += 1) {
      const query = nextCursor
        ? `view=paused&createdAt=${encodeURIComponent(nextCursor.createdAt)}&id=${encodeURIComponent(nextCursor.id)}`
        : "view=paused";
      const page = await readManagedView(query);
      if (ticket !== epoch.current) return;
      if (!page.ok || page.view !== "paused") {
        setBanner(UNVERIFIED_GOALS);
        setReading(false);
        return;
      }
      rows = dedupeGoals([...rows, ...page.goals]);
      more = page.hasMore;
      nextCursor = page.nextCursor;
      pages += 1;
      if (!more) break;
    }
    const ids = new Set(active.goals.map((goal) => goal.id.toLowerCase()));
    setMainGoals(active.goals.filter((goal) => goal.status === "active"));
    setOtherGoals(rows.filter((goal) => goal.status === "paused" && !ids.has(goal.id.toLowerCase())));
    setHasMore(more && nextCursor != null);
    setCursor(nextCursor);
    setCap(active.cap);
    pagesLoaded.current = Math.max(1, pages);
    if (clearOnSuccess) setBanner(null);
    setReading(false);
  }

  async function showMore() {
    if (!cursor || reading || showMoreFlight.current) return;
    const ticket = epoch.current;
    showMoreFlight.current = true;
    setReading(true);
    const page = await readManagedView(
      `view=paused&createdAt=${encodeURIComponent(cursor.createdAt)}&id=${encodeURIComponent(cursor.id)}`
    );
    if (ticket !== epoch.current) {
      showMoreFlight.current = false;
      return;
    }
    showMoreFlight.current = false;
    setReading(false);
    if (!page.ok || page.view !== "paused") {
      setBanner("That page could not be loaded.");
      return;
    }
    setOtherGoals((current) => dedupeGoals([...current, ...page.goals]));
    setHasMore(page.hasMore && page.nextCursor != null);
    setCursor(page.nextCursor);
    pagesLoaded.current += 1;
    setBanner(null);
  }

  async function rosterFor(incomingId: string): Promise<SwitchGoalChoice[] | null> {
    const [active, incoming] = await Promise.all([
      readManagedView("view=active"),
      readManagedView(`view=goal&id=${encodeURIComponent(incomingId)}`),
    ]);
    if (!active.ok || active.view !== "active") return null;
    if (incoming.ok && incoming.view === "goal") {
      if (!incoming.goal || incoming.goal.status !== "paused") {
        setOtherGoals((current) => current.filter((goal) => goal.id !== incomingId));
      } else {
        setOtherGoals((current) => current.map((goal) => (goal.id === incomingId ? incoming.goal! : goal)));
      }
    }
    setMainGoals(active.goals.filter((goal) => goal.status === "active"));
    setCap(active.cap);
    return active.goals.filter((goal) => goal.status === "active").map(choiceOf);
  }

  function goalCard(goal: ManagedGoalCard, category: "main" | "other") {
    return (
      <li key={goal.id} className="py-4">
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
      </li>
    );
  }

  return (
    <div className="space-y-5">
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
