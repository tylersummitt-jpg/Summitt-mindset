import Link from "next/link";
import { GoalObjectiveLine } from "@/components/VictoryGoalCardActions";
import { goalWinCountLabel } from "@/components/victory-goal-copy";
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
};

type VictoryRoomTopCardProps = {
  profile: VictoryRoomProfileIdentity;
  goals: VictoryRoomGoalRow[];
  showEditIdentityLink?: boolean;
  showAddGoal?: boolean;
  goalsUnavailable?: boolean;
  progressKnown: boolean;
  completedCount: number;
  futureGoals: VictoryRoomFutureGoal[] | null;
  futureTotal: number | null;
  futureHasMore: boolean;
};

function savedLaterLabel(count: number): string {
  return count === 1 ? "1 goal saved for later" : `${count} goals saved for later`;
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
        key={`${completedCount}:${goals.map((goal) => `${goal.id}:${goal.completedToday ? 1 : 0}:${goal.goalWinCount ?? "x"}`).join("|")}`}
        goals={goals}
        showAddGoal={showAddGoal}
        goalsUnavailable={goalsUnavailable}
        progressKnown={progressKnown}
        completedCount={completedCount}
      />

      <details className="group overflow-hidden rounded-2xl border border-white/10 bg-[#162131]">
        <summary className={summaryClass}>
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#FF892E]/15 text-[#FF892E]">
            <VrIconCalendar className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-bold text-white">My Future Goals</span>
            <span className="block break-words text-sm text-stone-400">
              {futureGoals == null || futureTotal == null
                ? "Saved goals could not be loaded"
                : savedLaterLabel(futureTotal)}
            </span>
          </span>
          <VrIconChevron className="h-5 w-5 shrink-0 text-[#FF892E] motion-safe:transition-transform group-open:rotate-180" />
        </summary>
        <div className="border-t border-white/10">
          {futureGoals == null ? (
            <p className="px-4 py-4 text-base text-stone-300">Saved goals could not be loaded.</p>
          ) : futureGoals.length === 0 ? (
            <p className="px-4 py-4 text-base text-stone-300">Goals you save for later will show up here.</p>
          ) : (
            <ul className="divide-y divide-white/10">
              {futureGoals.map((goal) => {
                const wins = goalWinCountLabel(goal.goalWinCount ?? 0);
                return (
                  <li key={goal.id} className="min-w-0 px-4 py-3.5">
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
                See all saved goals
              </Link>
            </p>
          ) : null}
        </div>
      </details>
    </div>
  );
}
