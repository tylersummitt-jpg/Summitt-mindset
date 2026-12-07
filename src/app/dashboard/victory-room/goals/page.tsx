import { auth, currentUser } from "@clerk/nextjs/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import {
  GoalObjectiveLine,
  VictoryGoalCardActions,
  type VictoryGoalCardModel,
} from "@/components/VictoryGoalCardActions";
import {
  vrAccentLink,
  vrBody,
  vrBodyMuted,
  vrPageGlow,
  vrPageInner,
  vrPageOuter,
  vrSectionCard,
  vrSectionTitle,
} from "@/components/victory-room-visual";
import {
  readActiveGoals,
  readCoachedGoalCap,
  readSavedAndHistoricalGoals,
  type MemberGoalRecord,
  type SavedGoalCursor,
} from "@/lib/v2-goal-operations";
import { savedGoalPresentation } from "@/components/victory-goal-copy";
import { countActiveGoalWinsForCommitments } from "@/lib/v2-win-public-read";

export const dynamic = "force-dynamic";

type PageProps = { searchParams?: Promise<{ createdAt?: string; id?: string }> };

function toCard(goal: MemberGoalRecord, counts: Map<string, number | null>): VictoryGoalCardModel {
  const presentation = savedGoalPresentation({
    status: goal.status,
    endedAt: goal.endedAt,
    goalWinCount: counts.get(goal.id) ?? null,
  });
  return {
    id: goal.id,
    behaviorStatement: goal.behaviorStatement,
    overarchingObjective: goal.overarchingObjective ?? null,
    objectivePosture: goal.objectivePosture ?? null,
    updatedAt: goal.updatedAt,
    status: goal.status === "proposed" ? "paused" : goal.status,
    goalWinCount: counts.get(goal.id) ?? null,
    cadenceKind: goal.cadenceKind,
    coachingAction: presentation.action === "" ? undefined : presentation.action,
  };
}

function rowLabel(goal: MemberGoalRecord, counts: Map<string, number | null>): string {
  return savedGoalPresentation({
    status: goal.status,
    endedAt: goal.endedAt,
    goalWinCount: counts.get(goal.id) ?? null,
  }).label;
}

export default async function AllGoalsPage({ searchParams }: PageProps) {
  const user = await currentUser();
  if (!user) redirect("/sign-in");
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");

  const params = searchParams ? await searchParams : {};
  const cursor: SavedGoalCursor | null =
    typeof params.createdAt === "string" &&
    params.createdAt.trim() &&
    typeof params.id === "string" &&
    params.id.trim()
      ? { createdAt: params.createdAt, id: params.id }
      : null;

  const [activeResult, savedResult, capResult] = await Promise.all([
    readActiveGoals(userId),
    readSavedAndHistoricalGoals({ clerkUserId: userId, cursor }),
    readCoachedGoalCap(),
  ]);

  const activeGoals = activeResult.ok ? activeResult.goals : [];
  const savedGoals = savedResult.ok ? savedResult.goals : [];
  const counts = await countActiveGoalWinsForCommitments({
    clerkUserId: userId,
    commitmentIds: [...activeGoals, ...savedGoals].map((goal) => goal.id),
  });
  const cap = capResult.ok && Number.isInteger(capResult.cap) && capResult.cap > 0 ? capResult.cap : null;
  const atCap = cap != null && activeGoals.length >= cap;
  const choices = activeGoals.map((goal) => ({
    id: goal.id,
    behaviorStatement: goal.behaviorStatement,
    updatedAt: goal.updatedAt,
  }));
  const completed = savedGoals.filter((goal) => goal.status === "completed");
  const earlier = savedGoals.filter((goal) => goal.status !== "completed");

  return (
    <div className={`victory-room-route-canvas ${vrPageOuter}`}>
      <div className={vrPageGlow} aria-hidden />
      <main className={vrPageInner}>
        <header className="mb-5">
          <h1 className={vrSectionTitle}>Manage My Goals</h1>
          <p className={`${vrBodyMuted} mt-2`}>
            <Link href="/dashboard/victory-room" className={`${vrAccentLink} inline-flex min-h-11 items-center`}>
              Back to Victory Room
            </Link>
          </p>
        </header>

        {!activeResult.ok || !savedResult.ok ? (
          <p className={`${vrBody} mb-6`}>Some of your goals could not be loaded.</p>
        ) : null}

        <section className={vrSectionCard}>
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-lg font-bold text-white">Active</h2>
            {cap != null && activeResult.ok && !atCap ? (
              <Link href="/dashboard/victory-room/goals/new" className={`${vrAccentLink} inline-flex min-h-11 items-center`}>
                + Add Goal
              </Link>
            ) : null}
          </div>
          {activeResult.ok && activeGoals.length === 0 ? (
            <p className={`${vrBodyMuted} mt-3`}>No coached goals yet.</p>
          ) : activeResult.ok ? (
            <ul className="mt-2 divide-y divide-white/10">
              {activeGoals.map((goal) => (
                <li key={goal.id} className="py-4">
                  <GoalObjectiveLine
                    posture={goal.objectivePosture}
                    text={goal.overarchingObjective}
                    className="break-words text-sm text-stone-400"
                  />
                  <p className="mt-1 break-words text-lg font-bold text-white">{goal.behaviorStatement}</p>
                  <VictoryGoalCardActions goal={toCard(goal, counts)} reporting />
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        {completed.length > 0 ? (
          <section className={vrSectionCard}>
            <h2 className="text-lg font-bold text-white">Completed</h2>
            <ul className="mt-2 divide-y divide-white/10">
              {completed.map((goal) => (
                <li key={goal.id} className="py-4">
                  <GoalObjectiveLine
                    posture={goal.objectivePosture}
                    text={goal.overarchingObjective}
                    className="break-words text-sm text-stone-400"
                  />
                  <p className="mt-1 break-words text-lg font-bold text-white">{goal.behaviorStatement}</p>
                  <VictoryGoalCardActions
                    goal={toCard(goal, counts)}
                    pauseChoices={choices}
                    atCap={atCap}
                  />
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {earlier.length > 0 ? (
          <section className={vrSectionCard}>
            <h2 className="text-lg font-bold text-white">Saved and earlier</h2>
            <ul className="mt-2 divide-y divide-white/10">
              {earlier.map((goal) => (
                <li key={goal.id} className="py-4">
                  <p className="text-xs font-semibold text-stone-400">{rowLabel(goal, counts)}</p>
                  <GoalObjectiveLine
                    posture={goal.objectivePosture}
                    text={goal.overarchingObjective}
                    className="mt-1 break-words text-sm text-stone-400"
                  />
                  <p className="mt-1 break-words text-lg font-bold text-white">{goal.behaviorStatement}</p>
                  <VictoryGoalCardActions
                    goal={toCard(goal, counts)}
                    pauseChoices={choices}
                    atCap={atCap}
                  />
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {savedResult.ok && savedResult.hasMore && savedResult.nextCursor ? (
          <p className="mt-2">
            <Link
              href={`/dashboard/victory-room/goals?createdAt=${encodeURIComponent(savedResult.nextCursor.createdAt)}&id=${encodeURIComponent(savedResult.nextCursor.id)}`}
              className={vrAccentLink}
            >
              Show more
            </Link>
          </p>
        ) : null}
      </main>
    </div>
  );
}
