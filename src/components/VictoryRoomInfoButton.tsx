"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { VrIconInfo } from "@/components/VictoryRoomIcons";
import { PROUD_MOMENT_STAT_QUOTE } from "@/lib/v2-victory-room-display";

const SLOT_ID = "victory-room-info-slot";

export function VictoryRoomInfoButton() {
  const [open, setOpen] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    setSlot(document.getElementById(SLOT_ID));
  }, []);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const panel = open ? (
    <div
      ref={panelRef}
      id={panelId}
      role="region"
      tabIndex={-1}
      aria-label="About the Victory Room"
      className="mt-3 rounded-2xl border border-white/10 bg-[#162131] p-4 text-base leading-relaxed text-stone-200 outline-none"
    >
      <p>“{PROUD_MOMENT_STAT_QUOTE}” — Pat Summitt</p>
      <p className="mt-3">
        Victory Room is your personal stack of evidence for who you&apos;re becoming.
      </p>
    </div>
  ) : null;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[#FF892E]/60 text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label="About the Victory Room"
        onClick={() => setOpen((current) => !current)}
      >
        <VrIconInfo className="h-5 w-5" />
      </button>
      {slot && panel ? createPortal(panel, slot) : null}
    </>
  );
}

export const VICTORY_ROOM_INFO_SLOT_ID = SLOT_ID;

export const MAIN_GOALS_INFO_QUOTE = "Think big, focus small.";
export const MAIN_GOALS_INFO_BODY =
  "Choose up to three Main Goals. These are the goals Coach Pat will focus on to help you stay accountable, make progress and succeed.";
export const OTHER_GOALS_INFO_QUOTE =
  "It's harder to stay on top than it is to make the climb. Continue to seek new goals.";
export const OTHER_GOALS_INFO_BODY =
  "Keep as many goals as you'd like and track your progress at your own pace. If you want Coach Pat to focus on one of these goals, simply make it a Main Goal. If you already have three Main Goals, choose one to move to My Other Goals.";

export function GoalCategoryInfoButton({
  label,
  quote,
  body,
  children,
}: {
  label: string;
  quote: string;
  body: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        {children}
        <button
          ref={buttonRef}
          type="button"
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[#FF892E]/60 text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={`About ${label}`}
          onClick={(event) => {
            event.stopPropagation();
            setOpen((current) => !current);
          }}
        >
          <VrIconInfo className="h-5 w-5" />
        </button>
      </div>
      {open ? (
        <div
          ref={panelRef}
          id={panelId}
          role="region"
          tabIndex={-1}
          aria-label={`About ${label}`}
          className="mt-3 rounded-2xl border border-white/10 bg-[#121a27] p-4 text-base leading-relaxed text-stone-200 outline-none"
        >
          <p>“{quote}” — Pat Summitt</p>
          <p className="mt-3">{body}</p>
        </div>
      ) : null}
    </div>
  );
}
