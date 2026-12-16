import { auth, currentUser } from "@clerk/nextjs/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ManageGoalsExperience } from "@/components/ManageGoalsExperience";
import { VrIconChevron } from "@/components/VictoryRoomIcons";
import {
  vrBody,
  vrPageGlow,
  vrPageInner,
  vrPageOuter,
  vrSectionTitle,
} from "@/components/victory-room-visual";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { readVictoryNavigationContext, withVictoryContext } from "@/lib/member-app-home-path";
import {
  MANAGEMENT_OTHER_GOAL_PAGE_SIZE,
  type ManagedGoalCard,
} from "@/lib/manage-goal-purpose";
import {
  readActiveGoals,
  readCoachedGoalCap,
  readSavedAndHistoricalGoals,
  type MemberGoalRecord,
} from "@/lib/v2-goal-operations";
import { countActiveGoalWinsForCommitments } from "@/lib/v2-win-public-read";

export const dynamic = "force-dynamic";

type PageProps = { searchParams?: Promise<{ day?: string; month?: string }> };

function toCard(goal: MemberGoalRecord, count: number | null): ManagedGoalCard | null {
  if ((goal.status !== "active" && goal.status !== "paused") || (goal.cadenceKind !== "daily" && goal.cadenceKind !== "non_daily")) {
    return null;
  }
  return {
    id: goal.id,
    behaviorStatement: goal.behaviorStatement,
    overarchingObjective: goal.overarchingObjective ?? null,
    objectivePosture: goal.objectivePosture ?? null,
    cadenceKind: goal.cadenceKind,
    status: goal.status,
    updatedAt: goal.updatedAt,
    createdAt: goal.createdAt,
    goalWinCount: count,
  };
}

export default async function ManageGoalsPage({ searchParams }: PageProps) {
  const user = await currentUser();
  if (!user) redirect("/sign-in");
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");
  const context = readVictoryNavigationContext(searchParams ? await searchParams : {});
  const backHref = withVictoryContext("/dashboard/victory-room", context);

  const entitlement = await readSessionMembershipEntitlement(userId);
  if (entitlement.status !== "entitled") {
    return (
      <div className={`victory-room-route-canvas ${vrPageOuter}`}>
        <div className={vrPageGlow} aria-hidden />
        <main className={vrPageInner}>
          <h1 className={vrSectionTitle}>Manage My Goals</h1>
          <p className={`${vrBody} mt-3`}>
            {entitlement.status === "lookup_failed"
              ? "We couldn't confirm membership. Please try again."
              : "An active membership is required."}
          </p>
        </main>
      </div>
    );
  }

  const [activeResult, savedResult, capResult] = await Promise.all([
    readActiveGoals(userId),
    readSavedAndHistoricalGoals({
      clerkUserId: userId,
      pageSize: MANAGEMENT_OTHER_GOAL_PAGE_SIZE,
      savedForLaterOnly: true,
    }),
    readCoachedGoalCap(),
  ]);

  if (!activeResult.ok || !savedResult.ok) {
    return (
      <div className={`victory-room-route-canvas ${vrPageOuter}`}>
        <div className={vrPageGlow} aria-hidden />
        <main className={vrPageInner}>
          <h1 className={vrSectionTitle}>Manage My Goals</h1>
          <p className={`${vrBody} mt-3`}>Some of your goals could not be loaded.</p>
          <p className="mt-4">
            <Link href={backHref} className="inline-flex min-h-11 items-center text-base font-bold text-[#FF892E]">
              Back to Victory Room
            </Link>
          </p>
        </main>
      </div>
    );
  }

  const counts = await countActiveGoalWinsForCommitments({
    clerkUserId: userId,
    commitmentIds: [...activeResult.goals, ...savedResult.goals].map((goal) => goal.id),
  });
  const mainGoals = activeResult.goals.flatMap((goal) => {
    const card = toCard(goal, counts.get(goal.id) ?? null);
    return card ? [card] : [];
  });
  const otherGoals = savedResult.goals.flatMap((goal) => {
    const card = toCard(goal, counts.get(goal.id) ?? null);
    return card ? [card] : [];
  });
  const cap = capResult.ok && Number.isInteger(capResult.cap) && capResult.cap > 0 ? capResult.cap : null;

  return (
    <div className={`victory-room-route-canvas ${vrPageOuter}`}>
      <div className={vrPageGlow} aria-hidden />
      <main className={vrPageInner}>
        <header className="mb-5 flex items-center gap-2">
          <Link
            href={backHref}
            aria-label="Back to Victory Room"
            className="inline-flex h-11 w-11 items-center justify-center text-[#FF892E]"
          >
            <VrIconChevron className="h-6 w-6 rotate-90" />
          </Link>
          <h1 className={vrSectionTitle}>Manage My Goals</h1>
        </header>
        <ManageGoalsExperience
          mainGoals={mainGoals}
          otherGoals={otherGoals}
          otherHasMore={savedResult.hasMore}
          otherCursor={savedResult.nextCursor}
          cap={cap}
          context={context}
        />
      </main>
    </div>
  );
}
