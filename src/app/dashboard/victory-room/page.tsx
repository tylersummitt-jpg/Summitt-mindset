import { currentUser } from "@clerk/nextjs/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import { UsableScreenMarker } from "@/components/mobile-measurement-client";
import { VictoryCalendarSection } from "@/components/VictoryCalendarSection";
import { VictoryRecentProofSection } from "@/components/VictoryRecentProofSection";
import { VictoryRoomInfoButton, VICTORY_ROOM_INFO_SLOT_ID } from "@/components/VictoryRoomInfoButton";
import { CustomerVoiceInvitation } from "@/components/customer-voice/customer-voice-invitation";
import { VictoryRoomTopCard } from "@/components/VictoryRoomTopCard";
import {
  vrAccentLink,
  vrEvolutionNudge,
  vrPageGlow,
  vrPageInner,
  vrPageOuter,
} from "@/components/victory-room-visual";
import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";
import { readActiveGoals, readCoachedGoalCap, readSavedAndHistoricalGoals } from "@/lib/v2-goal-operations";
import { isSubscribedFromPublicMetadata } from "@/lib/onboarding-subscription-metadata";
import { detectSummittMindsetPlatformRequest } from "@/lib/native-app/is-native-summitt-mindset-app-request";
import {
  memberExperiencePlatform,
  recordMemberExperienceEvent,
} from "@/lib/member-experience-event";
import {
  buildGoalsDayHref,
  formatGoalsDayHeading,
  resolveGoalsDay,
  resolveVictoryCalendarPageState,
} from "@/lib/v2-victory-calendar";
import { loadVictoryEvolutionNudge } from "@/lib/v2-victory-evolution-nudge";
import { loadVictoryRoomView } from "@/lib/v2-victory-room-view";
import { presentActiveGoalCards, type GoalDaySnapshot } from "@/lib/v2-goal-day-completion";
import {
  countActiveGoalWinsForCommitments,
  loadGoalDaySnapshots,
  loadPublicVictoryWinsForUser,
  loadPublicVictoryWinsForUserLocalDay,
  loadVictoryWinMonthMarkersForUser,
  type PublicWinDto,
  type VictoryWinMonthDayMarker,
} from "@/lib/v2-win-public-read";

function memberLocalDateLabel(timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  };
  try {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone }).format(new Date());
  } catch {
    return new Intl.DateTimeFormat("en-US", options).format(new Date());
  }
}

export const dynamic = "force-dynamic";

type VictoryRoomSearchParams = {
  month?: string;
  day?: string;
  goalsDay?: string;
};

type PageProps = {
  searchParams?: Promise<VictoryRoomSearchParams>;
};

async function resolveVictoryRoomSearchParams(
  searchParams: PageProps["searchParams"]
): Promise<VictoryRoomSearchParams> {
  if (!searchParams) return {};
  return await searchParams;
}

export default async function VictoryRoomPage({ searchParams }: PageProps) {
  const user = await currentUser();
  if (!user?.id) redirect("/sign-in");

  const md = (user.publicMetadata || {}) as Record<string, unknown>;
  const timeZone = resolveUserTimezone(md?.timezone);
  const params = await resolveVictoryRoomSearchParams(searchParams);
  const todayKey = getDateKeyInTimezone(new Date(), timeZone);
  const selectedGoalDay = resolveGoalsDay({ requestedDay: params.goalsDay, todayKey }) ?? todayKey;
  const currentMonthKey = todayKey.slice(0, 7);
  const calendarState = resolveVictoryCalendarPageState({
    requestedMonth: params.month,
    requestedDay: params.day,
    todayKey,
  }) ?? { monthKey: currentMonthKey, selectedDay: null };

  const [view, publicWins, activeResult, capResult, futureResult] = await Promise.all([
    loadVictoryRoomView(user.id, { timeZone }),
    loadPublicVictoryWinsForUser({
      clerkUserId: user.id,
      recentLimit: 3,
    }),
    readActiveGoals(user.id),
    readCoachedGoalCap(),
    readSavedAndHistoricalGoals({
      clerkUserId: user.id,
      pageSize: 20,
      savedForLaterOnly: true,
    }),
  ]);

  const activeGoals = activeResult.ok ? activeResult.goals : [];
  const futureGoals = futureResult.ok ? futureResult.goals : [];
  const cap =
    capResult.ok && Number.isInteger(capResult.cap) && capResult.cap > 0 ? capResult.cap : null;
  const [winCounts, daySnapshots] = await Promise.all([
    countActiveGoalWinsForCommitments({
      clerkUserId: user.id,
      commitmentIds: futureGoals.map((goal) => goal.id),
    }),
    activeResult.ok
      ? loadGoalDaySnapshots({
          clerkUserId: user.id,
          commitmentIds: activeGoals.map((goal) => goal.id),
          timeZone,
          dayKey: selectedGoalDay,
        })
      : Promise.resolve(new Map<string, GoalDaySnapshot>()),
  ]);
  const progressKnown = activeResult.ok && daySnapshots != null;
  const goalCards = presentActiveGoalCards({
    roster: activeGoals.map((goal) => ({
      id: goal.id,
      behaviorStatement: goal.behaviorStatement,
      overarchingObjective: goal.overarchingObjective ?? null,
      objectivePosture: goal.objectivePosture ?? null,
      cadenceKind: goal.cadenceKind,
    })),
    snapshots: daySnapshots,
    dayKey: selectedGoalDay,
  });
  const futureCards = futureGoals.map((goal) => ({
    id: goal.id,
    behaviorStatement: goal.behaviorStatement,
    overarchingObjective: goal.overarchingObjective ?? null,
    objectivePosture: goal.objectivePosture ?? null,
    goalWinCount: winCounts.get(goal.id) ?? null,
    status: goal.status,
    endedAt: goal.endedAt,
  }));

  const evolutionNudge =
    activeGoals.length > 0 ? await loadVictoryEvolutionNudge({ clerkUserId: user.id }) : null;

  const [markers, dayWins] = await Promise.all([
    loadVictoryWinMonthMarkersForUser({
      clerkUserId: user.id,
      timeZone,
      monthKey: calendarState.monthKey,
    }),
    calendarState.selectedDay
      ? loadPublicVictoryWinsForUserLocalDay({
          clerkUserId: user.id,
          timeZone,
          dayKey: calendarState.selectedDay,
        })
      : Promise.resolve([] as PublicWinDto[]),
  ]);
  const calendarMarkers: Record<string, VictoryWinMonthDayMarker> = markers.markers;
  const selectedWins = dayWins;

  if (isSubscribedFromPublicMetadata(md)) {
    try {
      const recorded = await recordMemberExperienceEvent({
        clerkUserId: user.id,
        metadata: md,
        eventType: "victory_room_visited",
        platform: memberExperiencePlatform(await detectSummittMindsetPlatformRequest()),
      });
      if (recorded.status === "failed") {
        console.warn("[member-experience] victory room visit was not recorded");
      }
    } catch {
      console.warn("[member-experience] victory room visit was not recorded");
    }
  }

  return (
    <div className={`victory-room-route-canvas ${vrPageOuter}`}>
      <div className={vrPageGlow} aria-hidden />
      <main className={vrPageInner}>
        <UsableScreenMarker surface="victory_room" startup />
        <header className="mb-5 sm:mb-6">
          <div className="flex items-center gap-3">
            <h1 className="min-w-0 flex-1 text-3xl font-bold tracking-tight text-white sm:text-4xl">Victory Room</h1>
            <VictoryRoomInfoButton />
          </div>
          <div id={VICTORY_ROOM_INFO_SLOT_ID} />
          <p className="mt-2 text-base text-stone-400">{memberLocalDateLabel(timeZone)}</p>
        </header>

        <CustomerVoiceInvitation />

        <VictoryRoomTopCard
          profile={view.profile}
          goals={goalCards}
          showEditIdentityLink={true}
          showAddGoal={cap != null && activeResult.ok && activeGoals.length < cap}
          goalsUnavailable={!activeResult.ok}
          progressKnown={progressKnown}
          completedCount={goalCards.filter((goal) => goal.completedToday).length}
          progressHeading={
            selectedGoalDay === todayKey
              ? "Today's Progress"
              : `Progress for ${formatGoalsDayHeading(selectedGoalDay, todayKey) ?? "the selected day"}`
          }
          goalsDayLabel={formatGoalsDayHeading(selectedGoalDay, todayKey) ?? "Today"}
          selectedDayKey={selectedGoalDay}
          todayKey={todayKey}
          returnToTodayHref={buildGoalsDayHref({
            monthKey: calendarState.monthKey,
            victoryDay: calendarState.selectedDay,
            goalsDay: null,
            todayKey,
          })}
          calendarMonth={calendarState.monthKey}
          calendarDay={calendarState.selectedDay}
          futureGoals={futureResult.ok ? futureCards : null}
          futureTotal={futureResult.ok ? futureResult.totalCount : null}
          futureHasMore={futureResult.ok ? futureResult.hasMore : false}
        />

        <VictoryRecentProofSection
          summaryCounts={publicWins.summaryCounts}
          wins={publicWins.recentWins}
          timeZone={timeZone}
          calendar={
            <VictoryCalendarSection
              monthKey={calendarState.monthKey}
              currentMonthKey={currentMonthKey}
              todayKey={todayKey}
              selectedDay={calendarState.selectedDay}
              markers={calendarMarkers}
              selectedWins={selectedWins}
              timeZone={timeZone}
            />
          }
        />

        {evolutionNudge ? (
          <section className={`${vrEvolutionNudge} mt-5`}>
            <h2 className="text-base font-bold text-white sm:text-lg">{evolutionNudge.headline}</h2>
            <p className="mt-3 text-base leading-relaxed text-stone-300">{evolutionNudge.body}</p>
            <Link href={evolutionNudge.href} className={`${vrAccentLink} mt-4 inline-flex min-h-11 items-center`}>
              Review recommendation
            </Link>
          </section>
        ) : null}
      </main>
    </div>
  );
}
