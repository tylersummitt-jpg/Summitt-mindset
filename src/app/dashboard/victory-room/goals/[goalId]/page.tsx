import { auth, currentUser } from "@clerk/nextjs/server";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { GoalObjectiveLine } from "@/components/VictoryGoalCardActions";
import { VictoryWinCard } from "@/components/VictoryWinCard";
import {
  vrAccentLink,
  vrBody,
  vrBodyMuted,
  vrPageGlow,
  vrPageInner,
  vrPageOuter,
  vrSectionTitle,
} from "@/components/victory-room-visual";
import { readGoalForMember } from "@/lib/v2-goal-operations";
import { formatVictoryRoomDate } from "@/lib/v2-victory-room-view";
import { buildEditWinHref } from "@/lib/v2-win-edit-origin";
import {
  countActiveGoalWinsForCommitments,
  loadPublicGoalWinsForCommitment,
  victoryCardDateInstant,
} from "@/lib/v2-win-public-read";
import { resolveUserTimezone } from "@/lib/timezone";

export const dynamic = "force-dynamic";

type PageProps = { params: Promise<{ goalId: string }> };

export default async function GoalWinsPage({ params }: PageProps) {
  const user = await currentUser();
  if (!user) redirect("/sign-in");
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");

  const { goalId } = await params;
  const goalResult = await readGoalForMember(userId, goalId);
  if (!goalResult.ok) {
    return (
      <main className={`victory-room-route-canvas ${vrPageOuter}`}>
        <div className={vrPageInner}>
          <h1 className={vrSectionTitle}>Goal Wins</h1>
          <p className={`${vrBody} mt-4`}>These Goal Wins could not be loaded.</p>
        </div>
      </main>
    );
  }
  if (!goalResult.goal) notFound();

  const md = (user.publicMetadata || {}) as Record<string, unknown>;
  const timeZone = resolveUserTimezone(md.timezone);
  const [wins, counts] = await Promise.all([
    loadPublicGoalWinsForCommitment({ clerkUserId: userId, commitmentId: goalResult.goal.id }),
    countActiveGoalWinsForCommitments({ clerkUserId: userId, commitmentIds: [goalResult.goal.id] }),
  ]);
  const total = counts.get(goalResult.goal.id) ?? null;

  return (
    <div className={`victory-room-route-canvas ${vrPageOuter}`}>
      <div className={vrPageGlow} aria-hidden />
      <main className={vrPageInner}>
        <p className="mb-4">
          <Link href="/dashboard/victory-room/goals" className={`${vrAccentLink} inline-flex min-h-11 items-center`}>
            Manage My Goals
          </Link>
        </p>
        <h1 className={vrSectionTitle}>Goal Wins</h1>
        <GoalObjectiveLine
          posture={goalResult.goal.objectivePosture}
          text={goalResult.goal.overarchingObjective}
          className={`${vrBodyMuted} mt-4 break-words`}
        />
        <p className="mt-1 break-words text-lg font-bold text-white">{goalResult.goal.behaviorStatement}</p>
        {total != null && total > 0 ? (
          <p className="mt-2 text-sm font-semibold text-[#FF892E]">
            {total === 1 ? "1 Goal Win" : `${total} Goal Wins`}
          </p>
        ) : null}
        {wins == null ? (
          <p className={`${vrBody} mt-6`}>These Goal Wins could not be loaded.</p>
        ) : wins.length === 0 ? (
          <p className={`${vrBodyMuted} mt-6`}>No Goal Wins for this goal yet.</p>
        ) : (
          <div className="mt-6 space-y-4">
            {wins.map((win) => (
              <VictoryWinCard
                key={win.id}
                displayTitle={win.displayTitle}
                displayBody={win.displayBody}
                dateLabel={formatVictoryRoomDate(victoryCardDateInstant(win), timeZone)}
                supportingQuote={win.supportingQuote}
                celebrationAppropriate={win.celebrationAppropriate}
                winKind={win.winKind}
                media={win.media}
                winId={win.id}
                editHref={buildEditWinHref(win.id, { kind: "victory-room" })}
                expectedUpdatedAt={win.updatedAt}
                showEditingControls
              />
            ))}
          </div>
        )}
        {total != null && wins != null && total > wins.length ? (
          <p className="mt-6">
            <Link href="/dashboard/victory-room/all-proof" className={vrAccentLink}>
              View all Victories
            </Link>
          </p>
        ) : null}
      </main>
    </div>
  );
}
