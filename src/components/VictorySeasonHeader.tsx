import { formatVictoryRoomDate } from "@/lib/v2-victory-room-view";
import type { SeasonGoalSnapshot } from "@/lib/v2-victory-season-proof-view";
import { formatUserFacingGoal } from "@/lib/v2-user-facing-goal";
import {
  vrBody,
  vrBodyMuted,
  vrLabel,
  vrSectionCard,
  vrSectionTitle,
} from "@/components/victory-room-visual";

type VictorySeasonHeaderProps = {
  seasonName: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  goalSnapshot: SeasonGoalSnapshot;
  timeZone: string;
};

function formatRange(
  startedAt: string,
  endedAt: string | null,
  timeZone: string
): string {
  const start = formatVictoryRoomDate(startedAt, timeZone);
  if (endedAt) {
    return `${start} — ${formatVictoryRoomDate(endedAt, timeZone)}`;
  }
  return `Started ${start}`;
}

export function VictorySeasonHeader({
  status,
  startedAt,
  endedAt,
  goalSnapshot,
  timeZone,
}: VictorySeasonHeaderProps) {
  const active = status === "active";
  const behavior =
    typeof goalSnapshot.behaviorStatement === "string" ? goalSnapshot.behaviorStatement.trim() : "";
  const heading = behavior || "Earlier accomplishments";

  return (
    <header className={`${vrSectionCard} mb-10 ${active ? "border-[#FF892E]/40" : "border-white/12"}`}>
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[#FF892E]/25 to-transparent"
        aria-hidden
      />
      <p className={vrLabel}>Goal history</p>
      <h1 className={`${vrSectionTitle} mt-3`}>{heading}</h1>
      <p className={`${vrBodyMuted} mt-2 text-sm`}>{formatRange(startedAt, endedAt, timeZone)}</p>
      {behavior ? (
        <p className={`${vrBody} mt-4 text-stone-300`}>
          <span className="font-medium text-stone-200">Action Goal: </span>
          {formatUserFacingGoal({ behaviorStatement: behavior })}
        </p>
      ) : null}
    </header>
  );
}
