import { auth, currentUser } from "@clerk/nextjs/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import { loadIdentityEditDraft } from "@/lib/load-identity-edit-draft";
import { getEffectiveCoachingAsk } from "@/lib/v2-adaptive-contract";
import { loadCommitmentById } from "@/lib/v2-commitment";
import { readActiveGoals } from "@/lib/v2-goal-operations";
import UpdateGoalClient from "./update-goal-client";

export const dynamic = "force-dynamic";

export default async function UpdateGoalPage() {
  const user = await currentUser();
  if (!user) redirect("/sign-in");

  const { userId } = await auth();
  if (!userId) redirect("/sign-in");

  const [activeResult, identityDraft] = await Promise.all([
    readActiveGoals(userId),
    loadIdentityEditDraft(userId),
  ]);

  if (!activeResult.ok) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-10">
        <h1 className="text-xl font-semibold text-gray-900">Edit a goal</h1>
        <p className="mt-3 text-sm text-gray-600">Your goals could not be loaded.</p>
      </main>
    );
  }

  if (activeResult.goals.length === 0) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-10">
        <h1 className="text-xl font-semibold text-gray-900">Edit a goal</h1>
        <p className="mt-3 text-sm leading-relaxed text-gray-600">You do not have a coached goal yet.</p>
        <p className="mt-6">
          <Link href="/dashboard/victory-room/goals/new" className="text-sm font-medium text-gray-900 underline">
            Add a Goal
          </Link>
        </p>
      </main>
    );
  }

  const identityAnchor = identityDraft.identityAnchorText?.trim() ?? "";
  const sole = activeResult.goals.length === 1 ? activeResult.goals[0] : null;
  const loadedSole = sole
    ? await loadCommitmentById({ clerkUserId: userId, commitmentId: sole.id })
    : null;
  if (loadedSole && !loadedSole.ok) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-10">
        <h1 className="text-xl font-semibold text-gray-900">Edit a goal</h1>
        <p className="mt-3 text-sm text-gray-600">Your goals could not be loaded.</p>
      </main>
    );
  }
  const active = loadedSole?.ok && loadedSole.commitment?.status === "active" ? loadedSole.commitment : null;
  const effectiveAsk = active ? getEffectiveCoachingAsk(active, Date.now()) : null;
  const showSplitAsk =
    Boolean(sole && effectiveAsk) &&
    effectiveAsk!.trim().replace(/\s+/g, " ") !== sole!.behaviorStatement.trim().replace(/\s+/g, " ");

  return (
    <UpdateGoalClient
      identityAnchor={identityAnchor}
      personalizationContext={{
        ingredientIds: identityDraft.ingredientIds,
        importantPeople: identityDraft.importantPeople.map((person) => ({
          relationship_type: person.relationship_type,
        })),
        identityAnchor,
      }}
      goals={activeResult.goals.map((goal) => ({
        id: goal.id,
        title: goal.title,
        behaviorStatement: goal.behaviorStatement,
        updatedAt: goal.updatedAt,
        cadence: goal.cadenceKind === "non_daily" ? "non_daily" : "daily",
      }))}
      effectiveCoachingAsk={showSplitAsk ? effectiveAsk : null}
    />
  );
}
