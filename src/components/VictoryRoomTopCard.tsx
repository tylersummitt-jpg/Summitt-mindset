import Link from "next/link";
import { GoalObjectiveLine } from "@/components/VictoryGoalCardActions";
import { goalWinCountLabel, savedGoalPresentation } from "@/components/victory-goal-copy";
import { VrIconCalendar, VrIconChevron, VrIconIdentity, VrIconTrophy } from "@/components/VictoryRoomIcons";
import {
  VictoryRoomActiveGoals,
  type VictoryRoomGoalRow,
} from "@/components/VictoryRoomActiveGoals";
import type { VictoryRoomProfileIdentity } from "@/lib/v2-victory-room-view";

export type VictoryRoomFutureGoal = {
  id: string;
  behaviorStatement: string;
  overarchingObjective: string | null;
  objectivePosture: string | null;
  goalWinCount: number | null;
  status: string;
  endedAt: string | null;
};

type VictoryRoomTopCardProps = {
  profile: VictoryRoomProfileIdentity;
  goals: VictoryRoomGoalRow[];
  showEditIdentityLink?: boolean;
  showAddGoal?: boolean;
  goalsUnavailable?: boolean;
  progressKnown: boolean;
  completedCount: number;
  progressHeading?: string;
  goalsDayLabel?: string;
  selectedDayKey?: string;
  todayKey?: string;
  returnToTodayHref?: string;
  calendarMonth?: string | null;
  calendarMarkers?: Record<string, { count: number; hasGoalWin: boolean; hasProudMoment: boolean }>;
  futureGoals: VictoryRoomFutureGoal[] | null;
  futureTotal: number | null;
  futureHasMore: boolean;
};

function savedAndPausedSummary(goals: VictoryRoomFutureGoal[], total: number): string {
  if (goals.length !== total) {
    return total === 1 ? "1 saved or paused goal" : `${total} saved and paused goals`;
  }
  const labels = goals.map(
    (goal) =>
      savedGoalPresentation({
        status: goal.status,
        endedAt: goal.endedAt,
        goalWinCount: goal.goalWinCount,
      }).label
  );
  const paused = labels.filter((label) => label === "Paused").length;
  const later = labels.filter((label) => label === "Saved for Later").length;
  const unclassified = labels.length - paused - later;
  if (unclassified === 0 && paused > 0 && later === 0) {
    return paused === 1 ? "1 paused goal" : `${paused} paused goals`;
  }
  if (unclassified === 0 && later > 0 && paused === 0) {
    return later === 1 ? "1 goal saved for later" : `${later} goals saved for later`;
  }
  if (unclassified === 0 && paused > 0 && later > 0) {
    const pausedPart = paused === 1 ? "1 paused" : `${paused} paused`;
    const laterPart = later === 1 ? "1 saved for later" : `${later} saved for later`;
    return `${pausedPart}, ${laterPart}`;
  }
  return total === 1 ? "1 goal" : `${total} goals`;
}

const summaryClass =
  "flex min-h-14 cursor-pointer list-none items-center gap-3 px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D] [&::-webkit-details-marker]:hidden";

export function VictoryRoomTopCard({
  profile,
  goals,
  showEditIdentityLink = false,
  showAddGoal = false,
  goalsUnavailable = false,
  progressKnown,
  completedCount,
  progressHeading,
  goalsDayLabel,
  selectedDayKey,
  todayKey,
  returnToTodayHref,
  calendarMonth,
  calendarMarkers,
  futureGoals,
  futureTotal,
  futureHasMore,
}: VictoryRoomTopCardProps) {
  const identity = profile.identity_anchor_text?.trim() ?? "";

  return (
    <div className="mb-5 space-y-4 sm:mb-6">
      <details className="group overflow-hidden rounded-2xl border border-white/10 bg-[#162131]">
        <summary className={summaryClass}>
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#FF892E]/15 text-[#FF892E]">
            <VrIconIdentity className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-bold text-white">Who I&apos;m Becoming</span>
            <span className="block text-sm text-stone-400">My Personal Identity</span>
          </span>
          <VrIconChevron className="h-5 w-5 shrink-0 text-[#FF892E] motion-safe:transition-transform group-open:rotate-180" />
        </summary>
        <div className="border-t border-white/10 px-4 py-4">
          <p className="break-words text-lg font-semibold leading-snug text-white">
            {identity || "Still being shaped — your identity line will show here."}
          </p>
          {showEditIdentityLink ? (
            <Link
              href="/dashboard/edit-identity"
              className="mt-3 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]"
            >
              Edit Identity
            </Link>
          ) : null}
        </div>
      </details>

      <VictoryRoomActiveGoals
        key={selectedDayKey ?? "today"}
        goals={goals}
        showAddGoal={showAddGoal}
        goalsUnavailable={goalsUnavailable}
        progressKnown={progressKnown}
        completedCount={completedCount}
        progressHeading={progressHeading}
        goalsDayLabel={goalsDayLabel}
        selectedDayKey={selectedDayKey}
        todayKey={todayKey}
        returnToTodayHref={returnToTodayHref}
        calendarMonth={calendarMonth}
        calendarMarkers={calendarMarkers}
      />

      <details className="group overflow-hidden rounded-2xl border border-white/10 bg-[#162131]">
        <summary className={summaryClass}>
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#FF892E]/15 text-[#FF892E]">
            <VrIconCalendar className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-bold text-white">Saved &amp; Paused Goals</span>
            <span className="block break-words text-sm text-stone-400">
              {futureGoals == null || futureTotal == null
                ? "Saved and paused goals could not be loaded"
                : futureTotal === 0
                  ? "None yet"
                  : savedAndPausedSummary(futureGoals, futureTotal)}
            </span>
          </span>
          <VrIconChevron className="h-5 w-5 shrink-0 text-[#FF892E] motion-safe:transition-transform group-open:rotate-180" />
        </summary>
        <div className="border-t border-white/10">
          {futureGoals == null ? (
            <p className="px-4 py-4 text-base text-stone-300">Saved and paused goals could not be loaded.</p>
          ) : futureGoals.length === 0 ? (
            <p className="px-4 py-4 text-base text-stone-300">
              Goals you pause or save for later will show up here.
            </p>
          ) : (
            <ul className="divide-y divide-white/10">
              {futureGoals.map((goal) => {
                const wins = goalWinCountLabel(goal.goalWinCount);
                const status = savedGoalPresentation({
                  status: goal.status,
                  endedAt: goal.endedAt,
                  goalWinCount: goal.goalWinCount,
                }).label;
                return (
                  <li key={goal.id} className="min-w-0 px-4 py-3.5">
                    <p className="text-xs font-semibold text-stone-400">{status}</p>
                    <GoalObjectiveLine
                      posture={goal.objectivePosture}
                      text={goal.overarchingObjective}
                      className="mb-1 break-words text-sm leading-snug text-stone-400"
                    />
                    <p className="break-words text-base font-bold leading-snug text-white">
                      {goal.behaviorStatement}
                    </p>
                    {wins ? (
                      <p className="mt-1.5 inline-flex items-center gap-1.5 text-sm font-semibold text-[#FF892E]">
                        <VrIconTrophy className="h-4 w-4 shrink-0" />
                        {wins}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          {futureHasMore ? (
            <p className="border-t border-white/10 px-4 py-3">
              <Link
                href="/dashboard/victory-room/goals"
                className="inline-flex min-h-11 items-center text-base font-bold text-[#FF892E]"
              >
                Manage My Goals
              </Link>
            </p>
          ) : null}
        </div>
      </details>
    </div>
  );
}
