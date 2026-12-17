import { auth, currentUser } from "@clerk/nextjs/server";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { GoalObjectiveLine } from "@/components/VictoryGoalCardActions";
import { VictoryCalendarGrid } from "@/components/VictoryCalendarGrid";
import { VrIconChevron } from "@/components/VictoryRoomIcons";
import { VictoryWinCard } from "@/components/VictoryWinCard";
import { vrBody, vrBodyMuted, vrPageGlow, vrPageInner, vrPageOuter, vrSectionTitle } from "@/components/victory-room-visual";
import { managementGoalWinCountLabel } from "@/components/victory-goal-copy";
import { readSessionMembershipEntitlement } from "@/lib/member-entitlement-gate";
import { isGoalUuid } from "@/lib/manage-goal-purpose";
import { readVictoryNavigationContext, withVictoryContext, type VictoryNavigationContext } from "@/lib/member-app-home-path";
import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";
import { readGoalForMember } from "@/lib/v2-goal-operations";
import {
  buildScopedVictoryCalendarHref,
  formatGoalsDayHeading,
  resolveVictoryCalendarPageState,
  type VictoryCalendarNavigation,
} from "@/lib/v2-victory-calendar";
import { formatVictoryRoomDate } from "@/lib/v2-victory-room-view";
import { buildEditWinHref } from "@/lib/v2-win-edit-origin";
import {
  PUBLIC_WINS_PAGE_LIMIT,
  countActiveGoalWinsForCommitments,
  loadGoalWinMonthMarkersForCommitment,
  loadPublicGoalWinsForCommitmentLocalDay,
  victoryCardDateInstant,
} from "@/lib/v2-win-public-read";

export const dynamic = "force-dynamic";

type GoalWinsSearch = { day?: string; month?: string; winsDay?: string; winsMonth?: string };

type PageProps = {
  params: Promise<{ goalId: string }>;
  searchParams?: Promise<GoalWinsSearch>;
};

function viewHref(args: {
  goalId: string;
  origin: VictoryNavigationContext;
  monthKey: string;
  currentMonthKey: string;
  todayKey: string;
  dayKey: string;
}): string {
  const navigation: VictoryCalendarNavigation = {
    path: `/dashboard/victory-room/goals/${args.goalId}`,
    monthParam: "winsMonth",
    dayParam: "winsDay",
    preserve: args.origin,
  };
  return (
    buildScopedVictoryCalendarHref({
      navigation,
      monthKey: args.monthKey,
      currentMonthKey: args.currentMonthKey,
      todayKey: args.todayKey,
      dayKey: args.dayKey,
    }) ?? `/dashboard/victory-room/goals/${args.goalId}`
  );
}

export default async function GoalWinsPage({ params, searchParams }: PageProps) {
  const user = await currentUser();
  if (!user) redirect("/sign-in");
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");

  const { goalId: rawGoalId } = await params;
  const goalId = rawGoalId.trim();
  if (!isGoalUuid(goalId)) notFound();

  const raw = searchParams ? await searchParams : {};
  const origin = readVictoryNavigationContext(raw);
  const backHref = withVictoryContext("/dashboard/victory-room/goals", origin);
  const entitlement = await readSessionMembershipEntitlement(userId);
  const goalResult = entitlement.status === "entitled" ? await readGoalForMember(userId, goalId) : null;

  const timeZone = resolveUserTimezone((user.publicMetadata as Record<string, unknown> | undefined)?.timezone);
  const todayKey = getDateKeyInTimezone(new Date(), timeZone);
  const currentMonthKey = todayKey.slice(0, 7);
  const calendar =
    resolveVictoryCalendarPageState({
      requestedMonth: raw.winsMonth,
      requestedDay: raw.winsDay,
      todayKey,
    }) ?? { monthKey: currentMonthKey, selectedDay: todayKey };
  const navigation: VictoryCalendarNavigation = {
    path: `/dashboard/victory-room/goals/${goalId}`,
    monthParam: "winsMonth",
    dayParam: "winsDay",
    preserve: origin,
  };
  const retryHref = viewHref({
    goalId,
    origin,
    monthKey: calendar.monthKey,
    currentMonthKey,
    todayKey,
    dayKey: calendar.selectedDay,
  });

  const [markers, dayWins, counts] =
    goalResult?.ok && goalResult.goal
      ? await Promise.all([
          loadGoalWinMonthMarkersForCommitment({
            clerkUserId: userId,
            commitmentId: goalResult.goal.id,
            timeZone,
            monthKey: calendar.monthKey,
          }),
          loadPublicGoalWinsForCommitmentLocalDay({
            clerkUserId: userId,
            commitmentId: goalResult.goal.id,
            timeZone,
            dayKey: calendar.selectedDay,
          }),
          countActiveGoalWinsForCommitments({ clerkUserId: userId, commitmentIds: [goalResult.goal.id] }),
        ])
      : [null, null, null];

  const goal = goalResult?.ok ? goalResult.goal : null;
  const countLabel = goal && counts ? managementGoalWinCountLabel(counts.get(goal.id) ?? null) : null;
  const dayHeading = formatGoalsDayHeading(calendar.selectedDay, todayKey);

  return (
    <div className={`victory-room-route-canvas ${vrPageOuter}`}>
      <div className={vrPageGlow} aria-hidden />
      <main className={vrPageInner}>
        <header className="mb-5 flex items-center gap-2">
          <Link
            href={backHref}
            aria-label="Back to Manage My Goals"
            className="inline-flex h-11 w-11 items-center justify-center text-[#FF892E]"
          >
            <VrIconChevron className="h-6 w-6 rotate-90" />
          </Link>
          <h1 className={vrSectionTitle}>Goal Wins</h1>
        </header>

        {entitlement.status !== "entitled" ? (
          <p className={vrBody}>
            {entitlement.status === "lookup_failed"
              ? "We couldn't confirm membership. Please try again."
              : "An active membership is required."}
          </p>
        ) : !goalResult || !goalResult.ok ? (
          <p className={vrBody}>This goal could not be loaded.</p>
        ) : !goal ? (
          notFound()
        ) : (
          <>
            <GoalObjectiveLine
              posture={goal.objectivePosture}
              text={goal.overarchingObjective}
              className={`${vrBodyMuted} break-words`}
            />
            <p className="mt-1 break-words text-lg font-bold text-white">{goal.behaviorStatement}</p>
            {countLabel ? <p className="mt-2 text-sm font-semibold text-[#FF892E]">{countLabel}</p> : null}

            {markers == null ? (
              <div role="alert" className="mt-6">
                <p className={vrBody}>These Goal Wins could not be loaded.</p>
                <p className="mt-4">
                  <Link href={retryHref} className="inline-flex min-h-11 items-center text-base font-bold text-[#FF892E]">
                    Try again
                  </Link>
                </p>
              </div>
            ) : (
              <>
                <p className={`${vrBodyMuted} mt-6`}>This calendar shows the days you&apos;ve accomplished this goal.</p>
                <VictoryCalendarGrid
                  monthKey={calendar.monthKey}
                  currentMonthKey={currentMonthKey}
                  todayKey={todayKey}
                  selectedDay={calendar.selectedDay}
                  markers={markers.markers}
                  navigation={navigation}
                />
                {dayHeading ? (
                  <div className="mt-8 border-t border-[#FF892E]/20 pt-8">
                    <h2 className="font-sans text-xl font-semibold tracking-tight text-stone-50">{dayHeading}</h2>
                    {dayWins == null ? (
                      <div role="alert" className="mt-4">
                        <p className={vrBody}>Goal Wins for this day could not be loaded.</p>
                        <p className="mt-4">
                          <Link href={retryHref} className="inline-flex min-h-11 items-center text-base font-bold text-[#FF892E]">
                            Try again
                          </Link>
                        </p>
                      </div>
                    ) : dayWins.length === 0 ? (
                      <p className={`${vrBodyMuted} mt-2`}>No Goal Wins recorded for this day.</p>
                    ) : (
                      <>
                        <ul className="mt-6 space-y-4">
                          {dayWins.map((win) => (
                            <li key={win.id}>
                              <VictoryWinCard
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
                            </li>
                          ))}
                        </ul>
                        {dayWins.length === PUBLIC_WINS_PAGE_LIMIT ? (
                          <p className={`${vrBodyMuted} mt-4`}>
                            Showing the latest {PUBLIC_WINS_PAGE_LIMIT} Goal Wins for this day.
                          </p>
                        ) : null}
                      </>
                    )}
                  </div>
                ) : null}
              </>
            )}
          </>
        )}
      </main>
    </div>
  );
}
