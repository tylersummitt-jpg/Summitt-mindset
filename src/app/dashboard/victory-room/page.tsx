import { currentUser } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { UsableScreenMarker } from "@/components/mobile-measurement-client";
import { VictoryCalendarSection } from "@/components/VictoryCalendarSection";
import { VictoryRecentProofSection } from "@/components/VictoryRecentProofSection";
import { VictoryRoomInfoButton, VICTORY_ROOM_INFO_SLOT_ID } from "@/components/VictoryRoomInfoButton";
import { CustomerVoiceInvitation } from "@/components/customer-voice/customer-voice-invitation";
import { VictoryRoomTopCard } from "@/components/VictoryRoomTopCard";
import {
  resolveWidgetInstallGuideAudience,
  shouldShowFirstWinWidgetReminder,
  VictoryRoomFirstWinWidgetReminder,
} from "@/components/VictoryRoomWidgetInstallGuide";
import {
  vrAccentLink,
  vrEvolutionNudge,
  vrPageGlow,
  vrPageInner,
  vrPageOuter,
} from "@/components/victory-room-visual";
import { getDateKeyInTimezone, resolveUserTimezone } from "@/lib/timezone";
import { readActiveGoals, readCoachedGoalCap } from "@/lib/v2-goal-operations";
import { isSubscribedFromPublicMetadata } from "@/lib/onboarding-subscription-metadata";
import { detectSummittMindsetPlatformRequest } from "@/lib/native-app/is-native-summitt-mindset-app-request";
import {
  memberExperiencePlatform,
  recordMemberExperienceEvent,
} from "@/lib/member-experience-event";
import {
  VICTORY_CALENDAR_PATH,
  formatGoalsDayHeading,
  resolveVictoryCalendarPageState,
} from "@/lib/v2-victory-calendar";
import { loadVictoryEvolutionNudge } from "@/lib/v2-victory-evolution-nudge";
import { loadVictoryRoomView } from "@/lib/v2-victory-room-view";
import { presentActiveGoalCards, type GoalDaySnapshot } from "@/lib/v2-goal-day-completion";
import { readGoalDayReflections } from "@/lib/v2-goal-day-reflection";
import { isGoalUuid } from "@/lib/manage-goal-purpose";
import { isValidOccurredOnDateKey } from "@/lib/v2-win-manual-fields";
import {
  loadGoalDaySnapshots,
  loadPublicVictoryWinsForUser,
  loadPublicVictoryWinsForUserLocalDay,
  loadRetainedGoalWinPresenceForUser,
  loadVictoryWinMonthMarkersForUser,
  type RetainedGoalWinPresence,
} from "@/lib/v2-win-public-read";

export const dynamic = "force-dynamic";

type VictoryRoomSearchParams = {
  month?: string;
  day?: string;
  goalsDay?: string;
  reflectGoal?: string | string[];
};

function reflectionOpenGoalId(args: {
  requestedDay: unknown;
  requestedReflectGoal: unknown;
  selectedDay: string;
  todayKey: string;
  activeGoalIds: readonly string[];
}): string | null {
  if (typeof args.requestedReflectGoal !== "string") return null;
  const goalId = args.requestedReflectGoal.trim().toLowerCase();
  if (!isGoalUuid(goalId)) return null;
  if (typeof args.requestedDay !== "string") return null;
  const requestedDay = args.requestedDay.trim();
  if (!isValidOccurredOnDateKey(requestedDay) || requestedDay > args.todayKey) return null;
  if (requestedDay !== args.selectedDay) return null;
  return args.activeGoalIds.some((id) => id.toLowerCase() === goalId) ? goalId : null;
}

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
  const currentMonthKey = todayKey.slice(0, 7);
  const calendarState = resolveVictoryCalendarPageState({
    requestedMonth: params.month,
    requestedDay: params.day,
    requestedGoalsDay: params.goalsDay,
    todayKey,
  }) ?? { monthKey: currentMonthKey, selectedDay: todayKey };
  const selectedGoalDay = calendarState.selectedDay;

  const [view, publicWins, activeResult, capResult] = await Promise.all([
    loadVictoryRoomView(user.id, { timeZone }),
    loadPublicVictoryWinsForUser({
      clerkUserId: user.id,
      recentLimit: 3,
    }),
    readActiveGoals(user.id),
    readCoachedGoalCap(),
  ]);
  const nativePlatform = await detectSummittMindsetPlatformRequest();
  const widgetInstallAudience = resolveWidgetInstallGuideAudience(
    nativePlatform,
    (await headers()).get("user-agent")
  );
  let retainedGoalWins: RetainedGoalWinPresence | null = null;
  if (widgetInstallAudience && publicWins.summaryCounts?.totalActiveGoalWins === 1) {
    try {
      retainedGoalWins = await loadRetainedGoalWinPresenceForUser(user.id);
    } catch {
      retainedGoalWins = null;
    }
  }
  const showFirstWinWidgetReminder = shouldShowFirstWinWidgetReminder({
    retainedGoalWins,
    activeGoalWins: publicWins.summaryCounts?.totalActiveGoalWins,
  });

  const activeGoals = activeResult.ok ? activeResult.goals : [];
  const cap =
    capResult.ok && Number.isInteger(capResult.cap) && capResult.cap > 0 ? capResult.cap : null;
  const daySnapshots = activeResult.ok
    ? await loadGoalDaySnapshots({
        clerkUserId: user.id,
        commitmentIds: activeGoals.map((goal) => goal.id),
        timeZone,
        dayKey: selectedGoalDay,
      })
    : new Map<string, GoalDaySnapshot>();
  const progressKnown = activeResult.ok && daySnapshots != null;
  const reflectionRead = await readGoalDayReflections({
    clerkUserId: user.id,
    commitmentIds: activeResult.ok ? activeGoals.map((goal) => goal.id) : [],
    dayKey: selectedGoalDay,
    timeZone,
    currentActions: new Map(
      activeGoals.map((goal) => [
        goal.id,
        { behaviorStatement: goal.behaviorStatement, cadenceKind: goal.cadenceKind },
      ])
    ),
  });
  const expandReflectionGoalId = activeResult.ok
    ? reflectionOpenGoalId({
        requestedDay: params.day,
        requestedReflectGoal: params.reflectGoal,
        selectedDay: selectedGoalDay,
        todayKey,
        activeGoalIds: activeGoals.map((goal) => goal.id),
      })
    : null;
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

  const evolutionNudge =
    activeGoals.length > 0 ? await loadVictoryEvolutionNudge({ clerkUserId: user.id }) : null;

  const [markers, selectedWins] = await Promise.all([
    loadVictoryWinMonthMarkersForUser({
      clerkUserId: user.id,
      timeZone,
      monthKey: calendarState.monthKey,
    }),
    loadPublicVictoryWinsForUserLocalDay({
      clerkUserId: user.id,
      timeZone,
      dayKey: calendarState.selectedDay,
    }),
  ]);
  const calendarMarkers = markers.markers;

  if (isSubscribedFromPublicMetadata(md)) {
    try {
      const recorded = await recordMemberExperienceEvent({
        clerkUserId: user.id,
        metadata: md,
        eventType: "victory_room_visited",
        platform: memberExperiencePlatform(nativePlatform),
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
        </header>

        <CustomerVoiceInvitation />

        <VictoryRoomTopCard
          profile={view.profile}
          goals={goalCards}
          showEditIdentityLink={true}
          showAddGoal={cap != null && activeResult.ok && activeGoals.length < cap}
          goalsUnavailable={!activeResult.ok}
          progressKnown={progressKnown}
          goalsDayLabel={formatGoalsDayHeading(selectedGoalDay, todayKey) ?? "Today"}
          selectedDayKey={selectedGoalDay}
          todayKey={todayKey}
          returnToTodayHref={VICTORY_CALENDAR_PATH}
          calendarMonth={calendarState.monthKey}
          calendarMarkers={calendarMarkers}
          reflections={reflectionRead.ok ? reflectionRead.notes : []}
          previousReflections={reflectionRead.ok ? reflectionRead.previousNotes : []}
          reflectionAbsences={reflectionRead.ok ? reflectionRead.absences : []}
          reflectionsUnavailable={!reflectionRead.ok}
          expandReflectionGoalId={expandReflectionGoalId}
          widgetInstallAudience={widgetInstallAudience}
        />

        {showFirstWinWidgetReminder ? (
          <VictoryRoomFirstWinWidgetReminder audience={widgetInstallAudience} />
        ) : null}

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
