import { auth, currentUser } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { loadIdentityEditDraft } from "@/lib/load-identity-edit-draft";
import { readActiveGoals, readCoachedGoalCap } from "@/lib/v2-goal-operations";
import NewGoalClient from "./new-goal-client";

export const dynamic = "force-dynamic";

export default async function NewGoalPage() {
  const user = await currentUser();
  if (!user) redirect("/sign-in");
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");

  const [activeResult, capResult, identityDraft] = await Promise.all([
    readActiveGoals(userId),
    readCoachedGoalCap(),
    loadIdentityEditDraft(userId),
  ]);

  if (!activeResult.ok || !capResult.ok || !Number.isInteger(capResult.cap) || capResult.cap < 1) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-10">
        <h1 className="text-xl font-bold text-white">Add a Goal</h1>
        <p className="mt-3 text-base text-stone-300">Adding a goal is unavailable right now.</p>
      </main>
    );
  }

  return (
    <NewGoalClient
      identityAnchor={identityDraft.identityAnchorText?.trim() ?? ""}
      personalizationContext={{
        ingredientIds: identityDraft.ingredientIds,
        importantPeople: identityDraft.importantPeople.map((person) => ({
          relationship_type: person.relationship_type,
        })),
        identityAnchor: identityDraft.identityAnchorText?.trim() ?? "",
      }}
      activeGoals={activeResult.goals.map((goal) => ({
        id: goal.id,
        behaviorStatement: goal.behaviorStatement,
        updatedAt: goal.updatedAt,
      }))}
      atCap={activeResult.goals.length >= capResult.cap}
    />
  );
}
