import { currentUser } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { vrPageGlow, vrPageInner, vrPageOuter } from "@/components/victory-room-visual";
import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";
import { editWinOriginHref, parseEditWinOrigin } from "@/lib/v2-win-edit-origin";
import { resolveManualWinOccurredOnPrefill } from "@/lib/v2-win-manual-fields";
import { readAllNonDeletedGoals } from "@/lib/v2-goal-operations";
import AddWinClient from "./add-win-client";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams?: Promise<{ from?: string; occurredOn?: string }>;
};

async function resolveSearchParams(searchParams: PageProps["searchParams"]) {
  if (!searchParams) return {};
  return await searchParams;
}

export default async function VictoryRoomAddWinPage({ searchParams }: PageProps) {
  const user = await currentUser();
  if (!user?.id) redirect("/sign-in");

  const md = (user.publicMetadata || {}) as Record<string, unknown>;
  const timeZone = resolveUserTimezone(md?.timezone);
  const params = await resolveSearchParams(searchParams);
  const today = getDateKeyInTimezone(new Date(), timeZone);
  const initialOccurredOn = resolveManualWinOccurredOnPrefill(params.occurredOn, today);
  const goalsResult = await readAllNonDeletedGoals(user.id);

  return (
    <div className={`victory-room-route-canvas ${vrPageOuter}`}>
      <div className={vrPageGlow} aria-hidden />
      <main className={vrPageInner}>
        <AddWinClient
          timeZone={timeZone}
          initialOccurredOn={initialOccurredOn}
          maxOccurredOn={today}
          goals={
            goalsResult.ok
              ? goalsResult.goals.map((goal) => ({
                  id: goal.id,
                  behaviorStatement: goal.behaviorStatement,
                }))
              : []
          }
          goalsUnavailable={!goalsResult.ok}
          cancelHref={editWinOriginHref(parseEditWinOrigin(params.from))}
        />
      </main>
    </div>
  );
}
