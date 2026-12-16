import { auth, currentUser } from "@clerk/nextjs/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import { VrIconChevron } from "@/components/VictoryRoomIcons";
import { vrPageGlow, vrPageInner, vrPageOuter, vrSectionTitle } from "@/components/victory-room-visual";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { readVictoryNavigationContext, withVictoryContext } from "@/lib/member-app-home-path";
import NewGoalClient from "./new-goal-client";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams?: Promise<{ category?: string; day?: string; month?: string }>;
};

export default async function NewGoalPage({ searchParams }: PageProps) {
  const user = await currentUser();
  if (!user) redirect("/sign-in");
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");
  const params = searchParams ? await searchParams : {};
  const context = readVictoryNavigationContext(params);
  const category = params.category === "other" ? "other" : params.category == null || params.category === "" || params.category === "main" ? "main" : null;
  const backHref = withVictoryContext("/dashboard/victory-room/goals", context);
  const entitlement = await readSessionMembershipEntitlement(userId);

  return (
    <div className={`victory-room-route-canvas ${vrPageOuter}`}>
      <div className={vrPageGlow} aria-hidden />
      <main className={vrPageInner}>
        <header className="mb-5 flex items-center gap-2">
          <Link href={backHref} aria-label="Back to Manage My Goals" className="inline-flex h-11 w-11 items-center justify-center text-[#FF892E]">
            <VrIconChevron className="h-6 w-6 rotate-90" />
          </Link>
          <h1 className={vrSectionTitle}>{category === "other" ? "Add Other Goal" : "Add Main Goal"}</h1>
        </header>
        {entitlement.status !== "entitled" ? (
          <p className="text-base text-stone-200">
            {entitlement.status === "lookup_failed"
              ? "We couldn't confirm membership. Please try again."
              : "An active membership is required."}
          </p>
        ) : category == null ? (
          <p className="text-base text-stone-200">This page could not be opened.</p>
        ) : (
          <NewGoalClient category={category} context={context} />
        )}
      </main>
    </div>
  );
}
