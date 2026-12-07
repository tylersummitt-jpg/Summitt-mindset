import { auth, currentUser } from "@clerk/nextjs/server";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { loadIdentityEditDraft } from "@/lib/load-identity-edit-draft";
import { getEffectiveCoachingAsk } from "@/lib/v2-adaptive-contract";
import { loadCommitmentById } from "@/lib/v2-commitment";
import { readGoalForMember } from "@/lib/v2-goal-operations";
import EditGoalClient from "./edit-goal-client";

export const dynamic = "force-dynamic";

type PageProps = { params: Promise<{ goalId: string }> };

export default async function EditGoalPage({ params }: PageProps) {
  const user = await currentUser();
  if (!user) redirect("/sign-in");
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");

  const { goalId } = await params;
  const goalResult = await readGoalForMember(userId, goalId);
  if (!goalResult.ok) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-10">
        <h1 className="text-xl font-bold text-white">Edit goal</h1>
        <p className="mt-3 text-base text-stone-300">This goal could not be loaded.</p>
      </main>
    );
  }
  if (!goalResult.goal) notFound();
  if (goalResult.goal.status !== "active" && goalResult.goal.status !== "paused") {
    return (
      <main className="mx-auto max-w-2xl px-6 py-10">
        <h1 className="text-xl font-bold text-white">Edit goal</h1>
        <p className="mt-3 text-base text-stone-300">
          This goal can be coached again from Manage My Goals. Editing keeps the same goal while it is coached or saved.
        </p>
        <p className="mt-6">
          <Link href="/dashboard/victory-room/goals" className="text-base font-bold text-[#FF892E] underline">
            Manage My Goals
          </Link>
        </p>
      </main>
    );
  }

  const identityDraft = await loadIdentityEditDraft(userId);
  const loadedActive =
    goalResult.goal.status === "active"
      ? await loadCommitmentById({ clerkUserId: userId, commitmentId: goalResult.goal.id })
      : null;
  if (loadedActive && !loadedActive.ok) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-10">
        <h1 className="text-xl font-bold text-white">Edit goal</h1>
        <p className="mt-3 text-base text-stone-300">This goal could not be loaded.</p>
      </main>
    );
  }
  const active =
    loadedActive?.ok && loadedActive.commitment?.status === "active" ? loadedActive.commitment : null;
  const effectiveAsk = active ? getEffectiveCoachingAsk(active, Date.now()) : null;
  const showSplitAsk =
    Boolean(effectiveAsk) &&
    effectiveAsk!.trim().replace(/\s+/g, " ") !== goalResult.goal.behaviorStatement.trim().replace(/\s+/g, " ");

  return (
    <EditGoalClient
      goalId={goalResult.goal.id}
      expectedUpdatedAt={goalResult.goal.updatedAt}
      currentBehaviorStatement={goalResult.goal.behaviorStatement}
      currentTitle={goalResult.goal.title}
      currentCadence={goalResult.goal.cadenceKind === "non_daily" ? "non_daily" : "daily"}
      identityAnchor={identityDraft.identityAnchorText?.trim() ?? ""}
      personalizationContext={{
        ingredientIds: identityDraft.ingredientIds,
        importantPeople: identityDraft.importantPeople.map((person) => ({
          relationship_type: person.relationship_type,
        })),
        identityAnchor: identityDraft.identityAnchorText?.trim() ?? "",
      }}
      effectiveCoachingAsk={showSplitAsk ? effectiveAsk : null}
      objectiveText={goalResult.goal.overarchingObjective ?? null}
      objectivePosture={goalResult.goal.objectivePosture ?? null}
    />
  );
}
