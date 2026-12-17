"use client";

import { useRouter } from "next/navigation";
import { VrIconArrow, VrIconGoal, VrIconStar } from "@/components/VictoryRoomIcons";
import {
  vrAccentLink,
  vrCalendarCellFuture,
  vrCalendarCellInteractive,
  vrCalendarCellSelected,
  vrCalendarCellToday,
  vrCalendarCellWin,
  vrCalendarNavBtn,
  vrCalendarWeekday,
} from "@/components/victory-room-visual";
import {
  VICTORY_CALENDAR_WEEKDAY_LABELS,
  buildLocatedVictoryCalendarHref,
  buildScopedVictoryCalendarHref,
  buildVictoryCalendarGrid,
  buildVictoryCalendarHref,
  formatVictoryCalendarMonthLabel,
  nextVictoryCalendarMonth,
  previousVictoryCalendarMonth,
  victoryCalendarDayAccessibleName,
  type VictoryCalendarNavigation,
} from "@/lib/v2-victory-calendar";

type VictoryCalendarDayMarker = {
  count: number;
  hasGoalWin: boolean;
  hasProudMoment: boolean;
};

type VictoryCalendarGridProps = {
  monthKey: string;
  currentMonthKey: string;
  todayKey: string;
  selectedDay: string | null;
  markers: Record<string, VictoryCalendarDayMarker>;
  compact?: boolean;
  onDaySelect?: () => void;
  navigation?: VictoryCalendarNavigation;
  calendarPath?: string;
};

export function VictoryCalendarGrid({
  monthKey,
  currentMonthKey,
  todayKey,
  selectedDay,
  markers,
  compact = false,
  onDaySelect,
  navigation,
  calendarPath,
}: VictoryCalendarGridProps) {
  const router = useRouter();
  const slots = buildVictoryCalendarGrid(monthKey);
  const monthLabel = formatVictoryCalendarMonthLabel(monthKey);
  const prevMonth = previousVictoryCalendarMonth(monthKey);
  const nextMonth = nextVictoryCalendarMonth(monthKey);
  const atCurrentMonth = monthKey >= currentMonthKey;
  const showBackToThisMonth = monthKey !== currentMonthKey;

  function hrefFor(nextMonthKey: string, dayKey: string | null): string | null {
    if (!navigation) {
      if (calendarPath) {
        return buildLocatedVictoryCalendarHref({
          path: calendarPath,
          monthKey: nextMonthKey,
          currentMonthKey,
          todayKey,
          dayKey,
        });
      }
      return buildVictoryCalendarHref({
        monthKey: nextMonthKey,
        currentMonthKey,
        todayKey,
        dayKey,
      });
    }
    return buildScopedVictoryCalendarHref({
      navigation,
      monthKey: nextMonthKey,
      currentMonthKey,
      todayKey,
      dayKey,
    });
  }

  function go(href: string | null) {
    if (!href) return;
    router.replace(href, { scroll: false });
  }

  if (!slots || !monthLabel) return null;

  return (
    <div className={compact ? undefined : "mt-8"}>
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          className={vrCalendarNavBtn}
          aria-label="Previous month"
          disabled={!prevMonth}
          onClick={() => {
            if (!prevMonth) return;
            go(hrefFor(prevMonth, selectedDay));
          }}
        >
          <VrIconArrow className="h-5 w-5 rotate-180" />
        </button>
        <p
          className={
            compact
              ? "min-w-0 flex-1 text-center text-sm font-semibold tracking-wide text-stone-100"
              : "min-w-0 flex-1 text-center font-sans text-lg font-semibold tracking-[0.14em] text-stone-50 sm:text-xl"
          }
        >
          {monthLabel.toUpperCase()}
        </p>
        <button
          type="button"
          className={vrCalendarNavBtn}
          aria-label="Next month"
          disabled={atCurrentMonth || !nextMonth}
          onClick={() => {
            if (atCurrentMonth || !nextMonth) return;
            go(hrefFor(nextMonth, selectedDay));
          }}
        >
          <VrIconArrow className="h-5 w-5" />
        </button>
      </div>

      {showBackToThisMonth ? (
        <p className="mt-3 text-center">
          <button
            type="button"
            className={`${vrAccentLink} text-sm`}
            aria-label="Back to This Month"
            onClick={() => go(hrefFor(currentMonthKey, selectedDay))}
          >
            Back to This Month
          </button>
        </p>
      ) : null}

      <div
        className={compact ? "mt-3 grid grid-cols-7 gap-1" : "mt-6 grid grid-cols-7 gap-x-0.5 gap-y-1"}
        role="group"
        aria-label={monthLabel}
      >
        {VICTORY_CALENDAR_WEEKDAY_LABELS.map((label, i) => (
          <div key={`wd-${i}`} className={vrCalendarWeekday} aria-hidden>
            {label}
          </div>
        ))}
        {slots.map((slot, i) => {
          if (slot.kind === "blank") {
            return <div key={`b-${i}`} className="min-h-11" aria-hidden />;
          }

          const marker = markers[slot.dateKey];
          const winCount = marker?.count ?? 0;
          const hasGoalWin = Boolean(marker?.hasGoalWin);
          const hasProudMoment = Boolean(marker?.hasProudMoment);
          const isToday = slot.dateKey === todayKey;
          const isFuture = slot.dateKey > todayKey;
          const isSelected = selectedDay === slot.dateKey;
          const name = victoryCalendarDayAccessibleName({
            dateKey: slot.dateKey,
            winCount,
            isToday,
            hasGoalWin,
            hasProudMoment,
          });

          if (isFuture) {
            return (
              <div key={slot.dateKey} className={`${vrCalendarCellFuture} min-w-0 max-w-full`}>
                {slot.dayOfMonth}
              </div>
            );
          }

          const winChrome = winCount > 0 ? vrCalendarCellWin : "";
          const todayChrome = isToday ? vrCalendarCellToday : "";
          const selectedChrome = isSelected ? vrCalendarCellSelected : "";

          return (
            <button
              key={slot.dateKey}
              type="button"
              className={`${vrCalendarCellInteractive} min-w-0 max-w-full ${winChrome} ${todayChrome} ${selectedChrome}`.trim()}
              aria-label={name ?? undefined}
              aria-pressed={isSelected}
              onClick={() => {
                onDaySelect?.();
                go(hrefFor(monthKey, slot.dateKey));
              }}
            >
              <span>{slot.dayOfMonth}</span>
              {winCount > 0 && (hasGoalWin || hasProudMoment || winCount > 1) ? (
                <span className="flex max-w-full items-center gap-0.5 text-[11px] leading-none text-[#FF892E]" aria-hidden>
                  {hasGoalWin ? (
                    <VrIconGoal className="h-3 w-3" />
                  ) : hasProudMoment ? (
                    <VrIconStar className="h-3 w-3" />
                  ) : null}
                  {winCount > 1 ? (
                    <span className="tabular-nums text-[#FF892E]">{winCount}</span>
                  ) : null}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
