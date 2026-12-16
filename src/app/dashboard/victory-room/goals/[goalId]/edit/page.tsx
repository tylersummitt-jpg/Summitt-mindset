import { auth, currentUser } from "@clerk/nextjs/server";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { VrIconChevron } from "@/components/VictoryRoomIcons";
import { vrPageGlow, vrPageInner, vrPageOuter, vrSectionTitle } from "@/components/victory-room-visual";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { readVictoryNavigationContext, withVictoryContext } from "@/lib/member-app-home-path";
import { readGoalForMember } from "@/lib/v2-goal-operations";
import EditGoalClient from "./edit-goal-client";

export const dynamic = "force-dynamic";

type PageProps = {
  params: Promise<{ goalId: string }>;
  searchParams?: Promise<{ day?: string; month?: string }>;
};

export default async function EditGoalPage({ params, searchParams }: PageProps) {
  const user = await currentUser();
  if (!user) redirect("/sign-in");
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");
  const { goalId } = await params;
  const context = readVictoryNavigationContext(searchParams ? await searchParams : {});
  const backHref = withVictoryContext("/dashboard/victory-room/goals", context);
  const entitlement = await readSessionMembershipEntitlement(userId);
  const goalResult = entitlement.status === "entitled" ? await readGoalForMember(userId, goalId) : null;

  return (
    <div className={`victory-room-route-canvas ${vrPageOuter}`}>
      <div className={vrPageGlow} aria-hidden />
      <main className={vrPageInner}>
        <header className="mb-5 flex items-center gap-2">
          <Link href={backHref} aria-label="Back to Manage My Goals" className="inline-flex h-11 w-11 items-center justify-center text-[#FF892E]">
            <VrIconChevron className="h-6 w-6 rotate-90" />
          </Link>
          <h1 className={vrSectionTitle}>Edit Goal</h1>
        </header>
        {entitlement.status !== "entitled" ? (
          <p className="text-base text-stone-200">
            {entitlement.status === "lookup_failed"
              ? "We couldn't confirm membership. Please try again."
              : "An active membership is required."}
          </p>
        ) : !goalResult || !goalResult.ok ? (
          <p className="text-base text-stone-200">This goal could not be loaded.</p>
        ) : !goalResult.goal ? (
          notFound()
        ) : goalResult.goal.status !== "active" && goalResult.goal.status !== "paused" ? (
          <p className="text-base text-stone-200">This goal is not on your Main or Other Goal lists.</p>
        ) : goalResult.goal.cadenceKind !== "daily" && goalResult.goal.cadenceKind !== "non_daily" ? (
          <p className="text-base text-stone-200">This goal could not be loaded.</p>
        ) : (
          <EditGoalClient
            goalId={goalResult.goal.id}
            expectedUpdatedAt={goalResult.goal.updatedAt}
            behaviorStatement={goalResult.goal.behaviorStatement}
            cadence={goalResult.goal.cadenceKind}
            purposeText={
              goalResult.goal.objectivePosture === "established" || goalResult.goal.objectivePosture === "achieved"
                ? goalResult.goal.overarchingObjective ?? null
                : null
            }
            category={goalResult.goal.status === "active" ? "main" : "other"}
            context={context}
          />
        )}
      </main>
    </div>
  );
}
