import Link from "next/link";
import { VrIconChevron, VrIconIdentity } from "@/components/VictoryRoomIcons";
import {
  VictoryRoomActiveGoals,
  type GoalDayReflectionView,
  type VictoryRoomGoalRow,
} from "@/components/VictoryRoomActiveGoals";
import type { GoalDayReflectionAbsenceView } from "@/components/GoalDayReflection";
import type { WidgetInstallGuideAudience } from "@/components/VictoryRoomWidgetInstallGuide";
import type { VictoryRoomProfileIdentity } from "@/lib/v2-victory-room-view";

type VictoryRoomTopCardProps = {
  profile: VictoryRoomProfileIdentity;
  goals: VictoryRoomGoalRow[];
  showEditIdentityLink?: boolean;
  showAddGoal?: boolean;
  goalsUnavailable?: boolean;
  progressKnown: boolean;
  goalsDayLabel?: string;
  selectedDayKey?: string;
  todayKey?: string;
  returnToTodayHref?: string;
  calendarMonth?: string | null;
  calendarMarkers?: Record<string, { count: number; hasGoalWin: boolean; hasProudMoment: boolean }>;
  reflections?: GoalDayReflectionView[];
  previousReflections?: GoalDayReflectionView[];
  reflectionAbsences?: GoalDayReflectionAbsenceView[];
  reflectionsUnavailable?: boolean;
  expandReflectionGoalId?: string | null;
  widgetInstallAudience?: WidgetInstallGuideAudience | null;
};

const summaryClass =
  "flex min-h-14 cursor-pointer list-none items-center gap-3 px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D] [&::-webkit-details-marker]:hidden";

export function VictoryRoomTopCard({
  profile,
  goals,
  showEditIdentityLink = false,
  showAddGoal = false,
  goalsUnavailable = false,
  progressKnown,
  goalsDayLabel,
  selectedDayKey,
  todayKey,
  returnToTodayHref,
  calendarMonth,
  calendarMarkers,
  reflections,
  previousReflections,
  reflectionAbsences,
  reflectionsUnavailable,
  expandReflectionGoalId = null,
  widgetInstallAudience = null,
}: VictoryRoomTopCardProps) {
  const identity = profile.identity_anchor_text?.trim() ?? "";

  return (
    <div className="mb-5 space-y-4 sm:mb-6">
      <details className="group overflow-hidden rounded-2xl border border-white/10 bg-[#162131]">
        <summary className={summaryClass}>
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#FF892E]/15 text-[#FF892E]">
            <VrIconIdentity className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-bold text-white">Who I&apos;m Becoming</span>
            <span className="block text-sm text-stone-400">My Personal Identity</span>
          </span>
          <VrIconChevron className="h-5 w-5 shrink-0 text-[#FF892E] motion-safe:transition-transform group-open:rotate-180" />
        </summary>
        <div className="border-t border-white/10 px-4 py-4">
          <p className="break-words text-lg font-semibold leading-snug text-white">
            {identity || "Still being shaped — your identity line will show here."}
          </p>
          {showEditIdentityLink ? (
            <Link
              href="/dashboard/edit-identity"
              className="mt-3 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]"
            >
              Edit Identity
            </Link>
          ) : null}
        </div>
      </details>

      <VictoryRoomActiveGoals
        goals={goals}
        showAddGoal={showAddGoal}
        goalsUnavailable={goalsUnavailable}
        progressKnown={progressKnown}
        goalsDayLabel={goalsDayLabel}
        selectedDayKey={selectedDayKey}
        todayKey={todayKey}
        returnToTodayHref={returnToTodayHref}
        calendarMonth={calendarMonth}
        calendarMarkers={calendarMarkers}
        reflections={reflections}
        previousReflections={previousReflections}
        reflectionAbsences={reflectionAbsences}
        reflectionsUnavailable={reflectionsUnavailable}
        expandReflectionGoalId={expandReflectionGoalId}
        widgetInstallAudience={widgetInstallAudience}
      />
    </div>
  );
}
